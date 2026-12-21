import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { assert, describe, it } from '@effect/vitest'
import type { ChatInbound } from '@notrecode/chat-bridge/contracts'
import { Effect, Layer, Queue, Redacted } from 'effect'
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { discordAdapter } from '../src/adapter.ts'
import { DiscordAuthor } from '@notrecode/chat-relay/discord-message'
import { fakeGateway, messageCreate } from './fake-gateway.ts'
import { fakeChannel, fakeDiscord, testInstance } from './fake-rest.ts'

/**
 * Multiplayer M57 (D140): a Discord guest's picture. The Gateway and REST history carry the author's avatar hash; the
 * adapter fetches the 64-pixel PNG from the CDN for the bridge to put on the guest's profile. Only Discord-shaped ids
 * and hashes build a path, so a poster cannot steer the fetch.
 */
const hash = '0123456789abcdef0123456789abcdef'
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

/** Discord's CDN on a loopback socket: one PNG at the one avatar path, 404 for anything else, every path recorded. */
const fakeCdn = Effect.gen(function* () {
  const paths: Array<string> = []
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const url = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const path = new URL(request.url, 'http://fixture')
        paths.push(`${path.pathname}${path.search}`)

        return path.pathname === `/avatars/444555666/${hash}.png` && path.searchParams.get('size') === '64'
          ? HttpServerResponse.uint8Array(png, { contentType: 'image/png' })
          : HttpServerResponse.text('not found', { status: 404 })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return { url, paths }
})

describe('Discord guest pictures (M57)', () => {
  it('keeps only a Discord-shaped avatar hash as the picture key', () => {
    assert.strictEqual(DiscordAuthor.avatarKeyOf({ avatar: hash }), hash)
    assert.strictEqual(DiscordAuthor.avatarKeyOf({ avatar: `a_${hash}` }), `a_${hash}`, 'an animated avatar')
    assert.isUndefined(DiscordAuthor.avatarKeyOf({ avatar: null }), 'the default avatar')
    assert.isUndefined(DiscordAuthor.avatarKeyOf({}))
    assert.isUndefined(DiscordAuthor.avatarKeyOf({ avatar: '../../evil' }))
    assert.deepStrictEqual(DiscordAuthor.of({ id: '1', username: 'ada', global_name: 'Ada', avatar: hash }), {
      authorId: '1',
      authorName: 'Ada',
      authorAvatar: hash,
    })
    assert.deepStrictEqual(DiscordAuthor.of({ id: '1', username: 'ada' }), { authorId: '1', authorName: 'ada' })
  })

  it.live('a Gateway message carries the author’s avatar hash, and the adapter fetches its PNG from the CDN', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const gateway = yield* fakeGateway
        const discord = yield* fakeDiscord([], fakeChannel())
        const cdn = yield* fakeCdn
        const adapter = yield* discordAdapter({
          token: Redacted.make('test-bot-token'),
          guildId: 'guild-1',
          channelId: 'channel-1',
          instance: testInstance(),
          socket: gateway.socket,
          baseUrl: discord.baseUrl,
          cdn: cdn.url,
        }).pipe(Effect.provide(FetchHttpClient.layer))
        const inbound = yield* Queue.unbounded<ChatInbound>()
        yield* adapter.listen({
          guilds: [],
          places: Effect.succeed([]),
          ready: () => Effect.void,
          message: message => Queue.offer(inbound, message).pipe(Effect.asVoid),
          command: () => Effect.succeed({ _tag: 'Reply', text: '' }),
          press: () => Effect.succeed({ _tag: 'Reply', text: '' }),
        })
        yield* gateway.hello(60_000)
        yield* gateway.next
        yield* gateway.dispatch({ t: 'READY', s: 1, d: { user: { id: 'bot-1', username: 'notrebot' } } })
        const author = { id: '444555666', username: 'ada', avatar: hash }
        yield* gateway.dispatch({ t: 'MESSAGE_CREATE', s: 2, d: messageCreate({ id: 'm-1', channel: 'thread-1', content: 'hi', author }) })
        const message = yield* Queue.take(inbound).pipe(Effect.timeout('4 seconds'))
        assert.strictEqual(message.authorAvatar, hash)
        const fetch = adapter.avatar
        assert.isDefined(fetch)
        if (fetch === undefined) return
        assert.deepStrictEqual(yield* fetch({ user: '444555666', key: hash }), png)
        assert.deepStrictEqual(cdn.paths, [`/avatars/444555666/${hash}.png?size=64`])
        assert.isUndefined(yield* fetch({ user: '444555666', key: '../users/@me' }), 'a key not shaped like a hash is never fetched')
        assert.isUndefined(yield* fetch({ user: '../x', key: hash }), 'nor a user id not shaped like a snowflake')
        assert.strictEqual(cdn.paths.length, 1)
        assert.isUndefined(yield* fetch({ user: '777', key: hash }), 'a picture the CDN does not have')
      }),
    ),
  )
})
