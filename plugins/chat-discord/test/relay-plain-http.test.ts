import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Redacted, Scope, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { discordAdapter } from '../src/adapter.ts'
import { fakeRelay } from './fake-relay.ts'
import { fakeChannel, fakeDiscord, testInstance } from './fake-rest.ts'

/**
 * Multiplayer M66 (VISION §6 item 34): a relay address over plain http to another machine would carry the relay token
 * readable on the network. A setting written before M66, or one that skipped the config check, is still refused when the
 * listener would first send the token: nothing is dialed, and `chat-bridge status` names https as the repair.
 */
const plain = 'http://10.9.9.9:7385/chat-bridge/relay'

describe('the relay token over plain http (M66)', () => {
  it.live('is never sent: the listener stops before the first frame and says to use https', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* fakeRelay
        const discord = yield* fakeDiscord([], fakeChannel())
        const adapter = yield* discordAdapter({
          token: Redacted.make('test-bot-token'),
          guildId: 'guild-1',
          channelId: 'channel-1',
          baseUrl: discord.baseUrl,
          instance: testInstance('/scratch/plain'),
          relay: { url: plain, token: Redacted.make('relay-secret'), socket: relay.socket, routed: { id: 'a', priority: 0 } },
        }).pipe(Effect.provide(FetchHttpClient.layer))
        yield* adapter
          .listen({
            guilds: [],
            places: Effect.succeed([]),
            ready: () => Effect.void,
            message: () => Effect.void,
            command: () => Effect.succeed({ _tag: 'Reply', text: '' }),
            press: () => Effect.succeed({ _tag: 'Reply', text: '' }),
          })
          .pipe(Scope.provide(yield* Effect.scope))
        const refused = yield* adapter.connectionChanges.pipe(
          Stream.filter(connection => connection.state === 'refused'),
          Stream.runHead,
          Effect.timeout('4 seconds'),
          Effect.map(Option.getOrThrow),
        )
        assert.include(refused.problem ?? '', 'plain http')
        assert.include(refused.hint ?? '', 'https://')
        assert.strictEqual(relay.dials.count, 0, 'the relay socket was never dialed')
        assert.strictEqual(yield* relay.unread, 0, 'not even the Hello with the token was written')

        const status = yield* adapter.relay
        assert.include(status?.problem ?? '', 'plain http', 'the status names the problem without dialing')
        assert.include(status?.hint ?? '', 'https://')
      }),
    ),
  )

  it.live('keeps loopback http for two servers on one machine', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* fakeRelay
        const discord = yield* fakeDiscord([], fakeChannel())
        const adapter = yield* discordAdapter({
          token: Redacted.make('test-bot-token'),
          guildId: 'guild-1',
          channelId: 'channel-1',
          baseUrl: discord.baseUrl,
          instance: testInstance('/scratch/loopback'),
          relay: {
            url: 'http://127.0.0.1:7385/chat-bridge/relay',
            token: Redacted.make('relay-secret'),
            socket: relay.socket,
            routed: { id: 'a', priority: 0 },
          },
        }).pipe(Effect.provide(FetchHttpClient.layer))
        yield* adapter
          .listen({
            guilds: [],
            places: Effect.succeed([]),
            ready: () => Effect.void,
            message: () => Effect.void,
            command: () => Effect.succeed({ _tag: 'Reply', text: '' }),
            press: () => Effect.succeed({ _tag: 'Reply', text: '' }),
          })
          .pipe(Scope.provide(yield* Effect.scope))
        const hello = yield* relay.next
        assert.strictEqual(hello._tag, 'Hello', 'the loopback relay gets the token as before')
      }),
    ),
  )
})
