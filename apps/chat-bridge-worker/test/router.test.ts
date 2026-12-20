import { DatabaseSync } from 'node:sqlite'
import { assert, describe, it } from '@effect/vitest'
import { Router, type RouterSql } from '../src/router.ts'

/**
 * Multiplayer M45 (D117 PROPOSED, VISION §6 item 34): several NOTREcode servers on one bot, no lock. The object routes
 * each chat event to the server that owns its conversation, sends a new channel post to one available server, and keeps
 * an offline server's events in its own durable outbox with one waiting line per outage. Places no routed server
 * watches keep the single-listener path: they go to the legacy outbox, as before.
 *
 * The router is synchronous SQL over the Durable Object's `storage.sql`; here the same statements run on node:sqlite.
 */
const database = (): RouterSql => {
  const db = new DatabaseSync(':memory:')
  const sql: RouterSql = {
    exec: (query, ...bindings) => {
      const statement = db.prepare(query)
      const rows = statement.columns().length > 0 ? statement.all(...bindings) : (statement.run(...bindings), [])
      return { toArray: () => rows as Array<Record<string, unknown>> }
    },
  }
  Router.migrate(sql)
  return sql
}

const now = 1_000_000
const thread = (place: string) => ({ place, guild: 'guild-1', kind: 'mirror' as const })
const channel = (place: string) => ({ place, guild: 'guild-1', kind: 'channel' as const })
const online = (...servers: ReadonlyArray<string>) => new Set(servers)

describe('the multi-server router', () => {
  it('a watched thread belongs to the server that mirrors it; its messages reach only that server', () => {
    const sql = database()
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
  })

  it('a thread one server already owns is not taken by another server watching it too', () => {
    const sql = database()
    Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-a')], now })
    Router.watch(sql, { server: 'b', priority: 9, places: [thread('thread-a')], now })
    assert.deepStrictEqual(Router.route(sql, { place: 'thread-a', message: 'm1', online: online('a', 'b'), now }), {
      _tag: 'Server',
      server: 'a',
      online: true,
    })
  })

  it('a new channel post goes to one available server, by priority then id, and the thread opened from it stays there', () => {
    const sql = database()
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
    assert.strictEqual((Router.route(sql, { place: 'post-1', message: 'reply-2', online: online('a', 'b'), now }) as { server: string }).server, 'b')
  })

  it('with nobody online, a channel post waits for the server that would take it first', () => {
    const sql = database()
    Router.watch(sql, { server: 'a', priority: 1, places: [channel('channel-1')], now })
    Router.watch(sql, { server: 'b', priority: 2, places: [channel('channel-1')], now })
    assert.deepStrictEqual(Router.route(sql, { place: 'channel-1', message: 'post-1', online: online(), now }), {
      _tag: 'Server',
      server: 'b',
      online: false,
    })
  })

  it('an offline owner gets its events when it comes back, and the chat shows one waiting line per outage', () => {
    const sql = database()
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
  })

  it('acks are per server: one server’s ack never drops another’s events', () => {
    const sql = database()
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
  })

  it('a place no routed server watches stays on the single-listener path, and the legacy watch list keeps working', () => {
    const sql = database()
    Router.watch(sql, { server: Router.legacy, priority: 0, places: [channel('channel-1'), thread('thread-1')], now })
    assert.deepStrictEqual(Router.route(sql, { place: 'thread-1', message: 'm1', online: online(), now }), { _tag: 'Legacy' })
    assert.deepStrictEqual(Router.route(sql, { place: 'channel-1', message: 'p1', online: online(), now }), { _tag: 'Legacy' })
    assert.deepStrictEqual(Router.route(sql, { place: 'elsewhere', message: 'm2', online: online(), now }), { _tag: 'Legacy' })
  })

  it('the polled places are every server’s watch list together, so one server’s list never stops another’s reads', () => {
    const sql = database()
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
  })

  it('a thread a server stops mirroring is released, and the next server watching it may claim it', () => {
    const sql = database()
    Router.watch(sql, { server: 'a', priority: 0, places: [thread('thread-x')], now })
    Router.watch(sql, { server: 'a', priority: 0, places: [], now })
    Router.watch(sql, { server: 'b', priority: 0, places: [thread('thread-x')], now })
    assert.strictEqual((Router.route(sql, { place: 'thread-x', message: 'm1', online: online('a', 'b'), now }) as { server: string }).server, 'b')
  })

  it('reports each routed server with its priority and what waits for it', () => {
    const sql = database()
    Router.join(sql, { server: 'a', priority: 3 })
    Router.enqueue(sql, { server: 'a', key: 'k', body: 'x' })
    assert.deepStrictEqual(Router.servers(sql, online()), [{ server: 'a', priority: 3, online: false, pending: 1 }])
  })
})
