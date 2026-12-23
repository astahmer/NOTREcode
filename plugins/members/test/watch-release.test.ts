import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { ThreadsEvent, threadsWatch } from '@notrecode/threads/contracts'
import { ClientFrame, layerStaticTokens, ServerFrame, serveSocket } from '@notrecode/transport'
import { type Cause, Effect, Fiber, Queue, Schema } from 'effect'
import type { NonEmptyReadonlyArray } from 'effect/Array'
import { Socket } from 'effect/socket'
import { membersAdd, orgsCreate } from '../src/contracts.ts'
import { alice, bob, createThread, crowdLists, database, membersKernel, root } from './harness.ts'

/**
 * What the members plugin keeps per person to take threads back is kept without a bound only while that person has a
 * watch open. A connection that drops closes its watches, so the person joins the 128 others that may be forgotten: the
 * memory grows with the people connected now, never with everyone who ever connected.
 */

const encodeFrame = Schema.encodeSync(Schema.fromJsonString(ClientFrame))
const decodeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerFrame))
const decodeEvent = Schema.decodeUnknownEffect(ThreadsEvent)

/** The server's end of an in-memory socket, and what the client does with its own: send, read, or vanish. */
const socketPair = Effect.gen(function* () {
  const toServer = yield* Queue.unbounded<string, Cause.Done>()
  const toClient = yield* Queue.unbounded<string>()
  const lost = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1006 }) })
  const write = (chunk: Uint8Array | string | Socket.CloseEvent): Effect.Effect<void> =>
    Socket.isCloseEvent(chunk) ? Effect.void : Effect.asVoid(Queue.offer(toClient, typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)))

  return {
    socket: Socket.make({
      reader: Effect.succeed({
        pull: Queue.takeAll(toServer).pipe(Effect.catchTag('Done', () => Effect.fail(lost))),
        upgrade: () => Effect.fail(new Socket.SocketError({ reason: new Socket.SocketUpgradeError({}) })),
      }),
      writer: Effect.succeed({
        write,
        writeAll: (chunks: NonEmptyReadonlyArray<string | Uint8Array>) => Effect.forEach(chunks, write, { discard: true }),
      }),
    }),
    send: (frame: ClientFrame) => Queue.offer(toServer, encodeFrame(frame)),
    read: Effect.flatMap(Queue.take(toClient), decodeFrame),
    /** The network goes away: no `Cancel`, no close frame from the client. */
    vanish: Effect.sync(() => void Queue.endUnsafe(toServer)),
  }
})

/**
 * Bob's page on a connection of its own: it opens the thread watch (from `cursor`, on a reconnect), reads its first event,
 * then the connection drops. Returns once the server closed that connection, so everything it held is released by then.
 */
const watchThenDrop = (kernel: KernelShape, cursor?: string) =>
  Effect.gen(function* () {
    const page = yield* socketPair
    const server = yield* serveSocket({ socket: page.socket, connectionId: 'bob-page', expose: [threadsWatch.id] }).pipe(
      Effect.provideService(Kernel, kernel),
      Effect.provide(layerStaticTokens(new Map([['bob-token', { participant: bob.participant, scope: {} }]]))),
      Effect.forkScoped,
    )
    yield* page.send({ _tag: 'Hello', token: 'bob-token', protocol: { min: 2, max: 2 } })
    assert.strictEqual((yield* page.read)._tag, 'Welcome')
    yield* page.send({ _tag: 'Stream', id: 'threads', operation: threadsWatch.id, input: {}, credit: 16, ...(cursor === undefined ? {} : { cursor }) })
    const frame = yield* page.read
    if (frame._tag !== 'Element' || frame.cursor === undefined) return assert.fail(`expected an element with a cursor, got ${frame._tag}`)
    yield* page.vanish
    yield* Fiber.join(server)

    return { event: yield* decodeEvent(frame.output), cursor: frame.cursor }
  })

describe('what a person was sent is released with their last watch', () => {
  // Planted fault: leave out `record.watches -= 1` in `watchedBy`, so a person who ever watched is kept for good. The
  // last event is then an `Upserted`: the server still remembers bob after 130 other people came by.
  it.effect('a dropped connection releases it: bob still resumes at once, and is forgotten once 128 others came by', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(root))
      const first = yield* watchThenDrop(kernel)
      assert.strictEqual(first.event._tag, 'Snapshot')

      // Nobody else came by: he is remembered, so the drop costs him no relist.
      const made = yield* createThread(kernel, alice, 'While away')
      const back = yield* watchThenDrop(kernel, first.cursor)
      assert.strictEqual(back.event._tag === 'Upserted' ? back.event.thread.id : back.event._tag, made.id)

      yield* crowdLists(kernel)
      yield* createThread(kernel, alice, 'While away again')
      const late = yield* watchThenDrop(kernel, back.cursor)
      assert.strictEqual(late.event._tag, 'Snapshot', 'forgotten, so his list is read again')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
