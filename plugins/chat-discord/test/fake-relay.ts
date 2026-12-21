import { Effect, Option, Queue } from 'effect'
import { Socket } from 'effect/socket'
import { decodeRelayRequest, type RelayEvent, type RelayRequest } from '@notrecode/chat-relay/relay-wire'

type ObjectFrame = { readonly _tag: 'Frame'; readonly json: string } | { readonly _tag: 'Close'; readonly code: number }

/**
 * The Cloudflare object's end of the relay socket, in memory: the test sends what the object would (the welcome, queued
 * events, a close with its code) and reads every request the server sent. `dials` counts connections, so a test can
 * prove a server never reached the relay at all.
 */
export const fakeRelay = Effect.gen(function* () {
  const toServer = yield* Queue.unbounded<ObjectFrame>()
  const fromServer = yield* Queue.unbounded<RelayRequest>()

  const dials = { count: 0 }
  const socket = Socket.make({
    reader: Effect.sync(() => {
      dials.count += 1
      return {
        pull: Effect.flatMap(Queue.take(toServer), frame =>
          frame._tag === 'Frame'
            ? Effect.succeed([frame.json] as const)
            : Effect.fail(new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: frame.code }) })),
        ),
        upgrade: () => Effect.void,
      }
    }),
    writer: Effect.succeed({
      write: chunk => {
        const decoded = typeof chunk === 'string' ? decodeRelayRequest(chunk) : Option.none()
        return decoded._tag === 'Some' ? Queue.offer(fromServer, decoded.value).pipe(Effect.asVoid) : Effect.void
      },
      writeAll: () => Effect.void,
    }),
  })
  return {
    socket,
    dials,
    welcome: Queue.offer(toServer, { _tag: 'Frame', json: JSON.stringify({ _tag: 'Welcome', pending: 0 }) }),
    /** The welcome a routed server reads after failover moved some of its conversations while it was away (M50). */
    welcomeMoved: (moved: ReadonlyArray<string>) => Queue.offer(toServer, { _tag: 'Frame', json: JSON.stringify({ _tag: 'Welcome', pending: 0, moved }) }),
    event: (event: RelayEvent) => Queue.offer(toServer, { _tag: 'Frame', json: JSON.stringify(event) }),
    close: (code: number) => Queue.offer(toServer, { _tag: 'Close', code }),
    /** The next request the server sent, bounded so one that never comes fails the test instead of hanging it. */
    next: Queue.take(fromServer).pipe(Effect.timeout('4 seconds')),
    /** Requests sent and not read yet. */
    unread: Queue.size(fromServer),
  }
})
