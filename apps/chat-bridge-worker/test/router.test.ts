import { assert, describe, it } from '@effect/vitest'
import { openSyncSqlite } from '@notrecode/storage/sync-sqlite'
import { Effect } from 'effect'
import { type Route, Router } from '../src/router.ts'

/**
 * Multiplayer M45 (D117 PROPOSED, VISION §6 item 34): several NOTREcode servers on one bot, no lock. The object routes
 * each chat event to the server that owns its conversation, sends a new channel post to one available server, and keeps
 * an offline server's events in its own durable outbox with one waiting line per outage. Places no routed server
 * watches keep the single-listener path: they go to the legacy outbox, as before.
 *
 * The router is synchronous SQL over the Durable Object's `storage.sql`; here the same statements run on an in-memory
 * SQLite opened as the server opens its own (`openSyncSqlite`).
 */
const database = openSyncSqlite(':memory:').pipe(Effect.tap(sql => Effect.sync(() => Router.migrate(sql))))

/** The routed server a route names, or `undefined` for the single-listener path. */
const serverOf = (route: Route) => (route._tag === 'Server' ? route.server : undefined)

const now = 1_000_000
const thread = (place: string) => ({ place, guild: 'guild-1', kind: 'mirror' as const })
const channel = (place: string) => ({ place, guild: 'guild-1', kind: 'channel' as const })
const online = (...servers: ReadonlyArray<string>) => new Set(servers)

describe('the multi-server router', () => {
  it.effect('a watched thread belongs to the server that mirrors it; its messages reach only that server', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-a'), channel('channel-1')], now })
      Router.watch(sql, { server: 'b', priority: 0, places: [thread('thread-b'), channel('channel-1')], now })
      const route = Router.route(sql, { place: 'thread-a', message: 'm1', online: online('a', 'b'), now })
      assert.deepStrictEqual(route, { _tag: 'Server', server: 'a', online: true })
      Router.enqueue(sql, { server: 'a', key: 'm1', body: '{"m":1}' })
      assert.deepStrictEqual(
        Router.events(sql, { server: 'a', after: 0 }).map(row => row.body),
        ['{"m":1}'],
      )
      assert.deepStrictEqual(Router.events(sql, { server: 'b', after: 0 }), [], 'never the other server')
      assert.strictEqual(Router.route(sql, { place: 'thread-b', message: 'm2', online: online('a', 'b'), now })._tag, 'Server')
    }),
  )

  it.effect('a thread one server already owns is not taken by another server watching it too', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-a')], now })
      Router.watch(sql, { server: 'b', priority: 9, places: [thread('thread-a')], now })
      assert.deepStrictEqual(Router.route(sql, { place: 'thread-a', message: 'm1', online: online('a', 'b'), now }), {
        _tag: 'Server',
        server: 'a',
        online: true,
      })
    }),
  )

  it.effect('a new channel post goes to one available server, by priority then id, and the thread opened from it stays there', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: 'a', priority: 1, places: [channel('channel-1')], now })
      Router.watch(sql, { server: 'b', priority: 5, places: [channel('channel-1')], now })
      Router.watch(sql, { server: 'c', priority: 5, places: [channel('channel-1')], now })
      assert.deepStrictEqual(Router.route(sql, { place: 'channel-1', message: 'post-1', online: online('a', 'b', 'c'), now }), {
        _tag: 'Server',
        server: 'b',
        online: true,
      })
      assert.deepStrictEqual(
        Router.route(sql, { place: 'channel-1', message: 'post-2', online: online('a', 'c'), now }),
        { _tag: 'Server', server: 'c', online: true },
        'b is offline: the next available one',
      )
      // Discord gives a thread opened from a message that message's id: its replies reach the server that got the post.
      assert.deepStrictEqual(Router.route(sql, { place: 'post-1', message: 'reply-1', online: online('a', 'b', 'c'), now }), {
        _tag: 'Server',
        server: 'b',
        online: true,
      })
      // The server then watches the thread as its mirror: the claim it already holds becomes firm.
      Router.watch(sql, { server: 'b', priority: 5, places: [channel('channel-1'), thread('post-1')], now })
      Router.watch(sql, { server: 'a', priority: 1, places: [channel('channel-1'), thread('post-1')], now })
      assert.strictEqual(serverOf(Router.route(sql, { place: 'post-1', message: 'reply-2', online: online('a', 'b'), now })), 'b')
    }),
  )

  it.effect('with nobody online, a channel post waits for the server that would take it first', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: 'a', priority: 1, places: [channel('channel-1')], now })
      Router.watch(sql, { server: 'b', priority: 2, places: [channel('channel-1')], now })
      assert.deepStrictEqual(Router.route(sql, { place: 'channel-1', message: 'post-1', online: online(), now }), {
        _tag: 'Server',
        server: 'b',
        online: false,
      })
    }),
  )

  it.effect('an offline owner gets its events when it comes back, and the chat shows one waiting line per outage', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-a')], now })
      const first = Router.route(sql, { place: 'thread-a', message: 'm1', online: online('b'), now })
      assert.deepStrictEqual(first, { _tag: 'Server', server: 'a', online: false })
      Router.enqueue(sql, { server: 'a', key: 'm1', body: 'one' })
      assert.isTrue(Router.waiting(sql, { place: 'thread-a', server: 'a', now }), 'the first held message posts the waiting line')
      Router.enqueue(sql, { server: 'a', key: 'm2', body: 'two' })
      assert.isFalse(Router.waiting(sql, { place: 'thread-a', server: 'a', now }), 'never a second line in the same outage')
      Router.enqueue(sql, { server: 'a', key: 'm2', body: 'two' })
      assert.strictEqual(Router.pending(sql, 'a'), 2, 'a key is held once')
      Router.join(sql, { server: 'a', priority: 0 })
      assert.deepStrictEqual(
        Router.events(sql, { server: 'a', after: 0 }).map(row => row.body),
        ['one', 'two'],
        'everything held, in order, after it comes back',
      )
      assert.isTrue(Router.waiting(sql, { place: 'thread-a', server: 'a', now }), 'a later outage gets its own line')
    }),
  )

  it.effect('acks are per server: one server’s ack never drops another’s events', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.enqueue(sql, { server: 'a', key: 'a1', body: 'a1' })
      Router.enqueue(sql, { server: 'b', key: 'b1', body: 'b1' })
      const [a1] = Router.events(sql, { server: 'a', after: 0 })
      const [b1] = Router.events(sql, { server: 'b', after: 0 })
      Router.ack(sql, { server: 'b', seq: Math.max(a1?.seq ?? 0, b1?.seq ?? 0) })
      assert.deepStrictEqual(
        Router.events(sql, { server: 'a', after: 0 }).map(row => row.body),
        ['a1'],
      )
      assert.deepStrictEqual(Router.events(sql, { server: 'b', after: 0 }), [])
    }),
  )

  it.effect('a place no routed server watches stays on the single-listener path, and the legacy watch list keeps working', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: Router.legacy, priority: 0, places: [channel('channel-1'), thread('thread-1')], now })
      assert.deepStrictEqual(Router.route(sql, { place: 'thread-1', message: 'm1', online: online(), now }), { _tag: 'Legacy' })
      assert.deepStrictEqual(Router.route(sql, { place: 'channel-1', message: 'p1', online: online(), now }), { _tag: 'Legacy' })
      assert.deepStrictEqual(Router.route(sql, { place: 'elsewhere', message: 'm2', online: online(), now }), { _tag: 'Legacy' })
    }),
  )

  it.effect('the polled places are every server’s watch list together, so one server’s list never stops another’s reads', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: Router.legacy, priority: 0, places: [channel('channel-1')], now })
      Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-a'), channel('channel-1')], now })
      Router.watch(sql, { server: 'b', priority: 0, places: [thread('thread-b')], now })
      assert.deepStrictEqual(
        Router.polled(sql).map(each => each.place),
        ['channel-1', 'thread-a', 'thread-b'],
      )
      Router.watch(sql, { server: 'b', priority: 0, places: [], now })
      assert.deepStrictEqual(
        Router.polled(sql).map(each => each.place),
        ['channel-1', 'thread-a'],
      )
    }),
  )

  it.effect('a thread a server stops mirroring is released, and the next server watching it may claim it', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-x')], now })
      Router.watch(sql, { server: 'a', priority: 0, places: [], now })
      Router.watch(sql, { server: 'b', priority: 0, places: [thread('thread-x')], now })
      assert.strictEqual(serverOf(Router.route(sql, { place: 'thread-x', message: 'm1', online: online('a', 'b'), now })), 'b')
    }),
  )

  it.effect('reports each routed server with its priority and what waits for it', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.join(sql, { server: 'a', priority: 3 })
      Router.enqueue(sql, { server: 'a', key: 'k', body: 'x' })
      assert.deepStrictEqual(Router.servers(sql, online()), [{ server: 'a', priority: 3, online: false, pending: 1 }])
    }),
  )
  describe('failover when the owning server never comes back (M50, D127 PROPOSED)', () => {
    const hour = 60 * 60_000
    /** a mirrors thread-a and is gone; b and c listen in channel-1 of the same Discord server; d only elsewhere. */
    const outage = Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-a'), channel('channel-1')], now })
      Router.watch(sql, { server: 'b', priority: 1, places: [channel('channel-1')], now })
      Router.watch(sql, { server: 'c', priority: 5, places: [channel('channel-1')], now })
      Router.watch(sql, { server: 'd', priority: 9, places: [{ place: 'channel-9', guild: 'guild-9', kind: 'channel' }], now })
      Router.route(sql, { place: 'thread-a', message: 'm1', online: online('b', 'c', 'd'), now })
      Router.enqueue(sql, { server: 'a', key: 'm1', body: 'thread-a:one' })
      Router.enqueue(sql, { server: 'a', key: 'x1', body: 'thread-other:kept' })
      Router.waiting(sql, { place: 'thread-a', server: 'a', now })

      return sql
    })
    const placeOf = (body: string) => body.split(':')[0]
    const rewrite = (place: string) => (body: string) => (placeOf(body) === place ? `${body}:moved` : undefined)

    it.effect('a conversation waiting longer than the window moves to an available server listening in the same Discord server, its held events with it', () =>
      Effect.gen(function* () {
        const sql = yield* outage
        assert.deepStrictEqual(Router.failover(sql, { online: online('b', 'c', 'd'), now: now + hour - 1, afterMs: hour }), [], 'not yet')
        const moves = Router.failover(sql, { online: online('b', 'c', 'd'), now: now + hour, afterMs: hour })
        assert.deepStrictEqual(moves, [{ place: 'thread-a', guild: 'guild-1', from: 'a', to: 'c' }], 'c: same Discord server, higher priority than b; never d')
        assert.strictEqual(Router.transfer(sql, { place: 'thread-a', from: 'a', to: 'c', rewrite: rewrite('thread-a') }), 1)
        assert.deepStrictEqual(
          Router.events(sql, { server: 'c', after: 0 }).map(row => row.body),
          ['thread-a:one:moved'],
        )
        assert.deepStrictEqual(
          Router.events(sql, { server: 'a', after: 0 }).map(row => row.body),
          ['thread-other:kept'],
          'another place’s events stay with a',
        )
        assert.deepStrictEqual(Router.route(sql, { place: 'thread-a', message: 'm2', online: online('b', 'c'), now: now + hour }), {
          _tag: 'Server',
          server: 'c',
          online: true,
        })
        assert.isTrue(Router.moved(sql, 'thread-a'), 'its messages say so, so c adopts the conversation')
        assert.deepStrictEqual(Router.failover(sql, { online: online('b', 'c'), now: now + 2 * hour, afterMs: hour }), [], 'moved once')
        assert.isTrue(Router.waiting(sql, { place: 'thread-a', server: 'c', now: now + hour }), 'the outage is over for this place')
      }),
    )

    it.effect('never moves with the window off, with nobody available, or with nobody listening in that Discord server', () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(Router.failover(yield* outage, { online: online('b', 'c'), now: now + 99 * hour, afterMs: 0 }), [], 'off')
        assert.deepStrictEqual(Router.failover(yield* outage, { online: online(), now: now + 99 * hour, afterMs: hour }), [], 'nobody up')
        assert.deepStrictEqual(Router.failover(yield* outage, { online: online('d'), now: now + 99 * hour, afterMs: hour }), [], 'only elsewhere')
        const back = yield* outage
        Router.join(back, { server: 'a', priority: 0 })
        assert.deepStrictEqual(Router.failover(back, { online: online('a', 'c'), now: now + 99 * hour, afterMs: hour }), [], 'a came back first')
      }),
    )

    it.effect('a server that came back over HTTP starts a fresh outage: the window counts from its next waiting message, not an old one', () =>
      Effect.gen(function* () {
        const sql = yield* outage
        // a pulls again over HTTP (no new Hello, no new Watch): the outage the waiting line was posted for is over.
        Router.seen(sql, { server: 'a', now: now + 10 * 60_000 })
        // Hours later a misses one minute of pulls: that is not an hour-long wait.
        assert.deepStrictEqual(Router.failover(sql, { online: online('c'), now: now + 3 * hour, afterMs: hour }), [], 'nothing waited an hour')
        Router.route(sql, { place: 'thread-a', message: 'm2', online: online('c'), now: now + 3 * hour })
        Router.enqueue(sql, { server: 'a', key: 'm2', body: 'thread-a:two' })
        assert.isTrue(Router.waiting(sql, { place: 'thread-a', server: 'a', now: now + 3 * hour }), 'a new outage reads its own waiting line')
        assert.deepStrictEqual(Router.failover(sql, { online: online('c'), now: now + 4 * hour - 1, afterMs: hour }), [])
        assert.deepStrictEqual(
          Router.failover(sql, { online: online('c'), now: now + 4 * hour, afterMs: hour }).map(move => move.to),
          ['c'],
        )
      }),
    )

    it.effect('the new owner keeps the conversation until it mirrors it, and the old one coming back does not take it again', () =>
      Effect.gen(function* () {
        const sql = yield* outage
        Router.failover(sql, { online: online('c'), now: now + hour, afterMs: hour })
        Router.watch(sql, { server: 'c', priority: 5, places: [channel('channel-1')], now: now + hour })
        assert.strictEqual(serverOf(Router.route(sql, { place: 'thread-a', message: 'm2', online: online('c'), now: now + hour })), 'c')
        Router.watch(sql, { server: 'c', priority: 5, places: [channel('channel-1'), thread('thread-a')], now: now + hour })
        assert.isFalse(Router.moved(sql, 'thread-a'), 'adopted: its messages are ordinary again')
        Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-a'), channel('channel-1')], now: now + 2 * hour })
        assert.strictEqual(serverOf(Router.route(sql, { place: 'thread-a', message: 'm3', online: online('a', 'c'), now: now + 2 * hour })), 'c')
      }),
    )

    it.effect('the old server coming back is told which conversations moved away, until it stops mirroring them', () =>
      Effect.gen(function* () {
        const sql = yield* outage
        assert.deepStrictEqual(Router.released(sql, 'a'), [], 'nothing moved yet')
        Router.failover(sql, { online: online('c'), now: now + hour, afterMs: hour })
        Router.watch(sql, { server: 'c', priority: 5, places: [channel('channel-1'), thread('thread-a')], now: now + hour })
        assert.deepStrictEqual(Router.released(sql, 'a'), ['thread-a'], 'though c adopted it and the hand-over record is gone')
        assert.deepStrictEqual(Router.released(sql, 'c'), [], 'only the server it left')
        // a reconnects and still lists the thread (its Watch goes out before it learns): it stays moved.
        Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-a'), channel('channel-1')], now: now + 2 * hour })
        assert.deepStrictEqual(Router.released(sql, 'a'), ['thread-a'])
        // a dropped the binding: its next watch list leaves the thread out, and the record goes.
        Router.watch(sql, { server: 'a', priority: 0, places: [channel('channel-1')], now: now + 2 * hour })
        assert.deepStrictEqual(Router.released(sql, 'a'), [])
      }),
    )
  })

  it.effect('the single-listener path and routed servers on one bot: each place keeps its own path, and a failover never touches the lock path', () =>
    Effect.gen(function* () {
      const sql = yield* database
      Router.watch(sql, { server: Router.legacy, priority: 0, places: [thread('thread-l'), channel('channel-1')], now })
      Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-a'), channel('channel-1')], now })
      Router.watch(sql, { server: 'b', priority: 0, places: [channel('channel-1')], now })
      assert.deepStrictEqual(Router.route(sql, { place: 'thread-l', message: 'l1', online: online('a', 'b'), now }), { _tag: 'Legacy' })
      assert.deepStrictEqual(Router.route(sql, { place: 'thread-a', message: 'a1', online: online('a', 'b'), now }), {
        _tag: 'Server',
        server: 'a',
        online: true,
      })
      assert.strictEqual(
        serverOf(Router.route(sql, { place: 'channel-1', message: 'p1', online: online('a', 'b'), now })),
        'a',
        'a channel both paths list: its new posts go to a routed server, never to both',
      )
      Router.watch(sql, { server: Router.legacy, priority: 0, places: [thread('thread-l')], now })
      assert.deepStrictEqual(
        Router.polled(sql).map(each => each.place),
        ['channel-1', 'thread-a', 'thread-l'],
        'the lock path’s new list replaces only its own',
      )
      Router.route(sql, { place: 'thread-a', message: 'a2', online: online('b'), now })
      Router.waiting(sql, { place: 'thread-a', server: 'a', now })
      const moves = Router.failover(sql, { online: online('b'), now: now + 1, afterMs: 1 })
      assert.deepStrictEqual(
        moves.map(each => each.place),
        ['thread-a'],
      )
      assert.deepStrictEqual(Router.route(sql, { place: 'thread-l', message: 'l2', online: online('b'), now: now + 1 }), { _tag: 'Legacy' })
    }),
  )
})
