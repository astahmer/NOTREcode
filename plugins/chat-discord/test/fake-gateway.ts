import { Effect, Queue, Schema } from 'effect'
import { Socket } from 'effect/socket'

/** A frame the fake Discord sends: a Gateway payload, or a close with its code. */
type ServerFrame = { readonly _tag: 'Frame'; readonly json: string } | { readonly _tag: 'Close'; readonly code: number }

const ClientFrame = Schema.Struct({ op: Schema.Int, d: Schema.optionalKey(Schema.Unknown) })
const decodeClientFrame = Schema.decodeUnknownSync(Schema.fromJsonString(ClientFrame))

/**
 * Discord's Gateway, in memory: the test pushes frames the way Discord would and reads every frame the client sent. No
 * socket opens and no network is touched; a close fails the client's pull with the same `SocketCloseError` a real
 * WebSocket close produces.
 */
export const fakeGateway = Effect.gen(function* () {
  const toClient = yield* Queue.unbounded<ServerFrame>()
  const fromClient = yield* Queue.unbounded<typeof ClientFrame.Type>()

  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Effect.flatMap(Queue.take(toClient), frame =>
        frame._tag === 'Frame'
          ? Effect.succeed([frame.json] as const)
          : Effect.fail(new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: frame.code }) })),
      ),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write: chunk => (typeof chunk === 'string' ? Queue.offer(fromClient, decodeClientFrame(chunk)).pipe(Effect.asVoid) : Effect.void),
      writeAll: () => Effect.void,
    }),
  })
  const send = (payload: { readonly op: number; readonly d: unknown; readonly t?: string; readonly s?: number }) =>
    Queue.offer(toClient, { _tag: 'Frame', json: JSON.stringify(payload) })
  return {
    socket,
    hello: (heartbeatInterval: number) => send({ op: 10, d: { heartbeat_interval: heartbeatInterval } }),
    dispatch: (input: { readonly t: string; readonly s: number; readonly d: unknown }) => send({ op: 0, t: input.t, s: input.s, d: input.d }),
    reconnect: send({ op: 7, d: null }),
    close: (code: number) => Queue.offer(toClient, { _tag: 'Close', code }),
    /** The next frame the client sent, bounded so a frame that never comes fails the test instead of hanging it. */
    next: Queue.take(fromClient).pipe(Effect.timeout('4 seconds')),
  }
})

/** A `MESSAGE_CREATE` as Discord sends it, with only the fields that vary per test. */
export const messageCreate = (input: {
  readonly id: string
  readonly channel: string
  readonly guild?: string
  readonly author?: { readonly id: string; readonly username: string; readonly bot?: boolean; readonly avatar?: string | null }
  readonly content: string
  readonly type?: number
  readonly webhook?: string
}) => ({
  id: input.id,
  channel_id: input.channel,
  guild_id: input.guild ?? 'guild-1',
  type: input.type ?? 0,
  content: input.content,
  tts: false,
  mentions: [],
  webhook_id: input.webhook,
  author: { ...(input.author ?? { id: 'discord-owner', username: 'owner' }), global_name: null },
})
