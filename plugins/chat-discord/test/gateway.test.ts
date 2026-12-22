import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Fiber, Queue, Redacted } from 'effect'
import { TestClock } from 'effect/testing'
import { DiscordGateway, type DiscordMessage, mirrorIntents } from '../src/gateway.ts'
import { fakeGateway, messageCreate } from './fake-gateway.ts'

const token = Redacted.make('test-bot-token')

const session = Effect.gen(function* () {
  const gateway = yield* fakeGateway
  const received = yield* Queue.unbounded<DiscordMessage>()
  const ready = yield* Queue.unbounded<string>()
  const fiber = yield* DiscordGateway.runSession({
    socket: gateway.socket,
    token,
    admitsGuild: guild => Effect.succeed(guild === 'guild-1'),
    onMessage: message => Queue.offer(received, message).pipe(Effect.asVoid),
    onReady: bot => Queue.offer(ready, bot.name).pipe(Effect.asVoid),
  }).pipe(Effect.forkScoped)

  return { gateway, received, ready, fiber, nextMessage: Queue.take(received).pipe(Effect.timeout('4 seconds')) }
})

describe('discord gateway session', () => {
  // The beat rides Discord's interval: on the test clock it fires when the test says so, never a millisecond early under
  // load (a beat read before READY carried `d: null`).
  it.effect('identifies with the token and exactly the mirror intents, then heartbeats with the last sequence', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { gateway, ready } = yield* session
        yield* gateway.hello(5)
        const identify = yield* gateway.next
        assert.strictEqual(identify.op, 2)
        assert.deepInclude(identify.d, { token: 'test-bot-token', intents: mirrorIntents })
        assert.strictEqual(mirrorIntents, 1 + 512 + 32_768, 'guilds, guild messages and message content, nothing more')
        yield* gateway.dispatch({ t: 'READY', s: 1, d: { user: { id: 'bot-1', username: 'notrebot' } } })
        assert.strictEqual(yield* Queue.take(ready), 'notrebot')
        yield* TestClock.adjust('5 millis')
        const beat = yield* gateway.next
        assert.deepStrictEqual(beat, { op: 1, d: 1 })
      }),
    ),
  )

  it.live('hands on a person’s message in the guild, and drops bots, webhooks, system notices and other guilds', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { gateway, received, nextMessage } = yield* session
        yield* gateway.hello(60_000)
        yield* gateway.next
        yield* gateway.dispatch({
          t: 'MESSAGE_CREATE',
          s: 2,
          d: messageCreate({ id: 'm-bot', channel: 't-1', content: 'echo', author: { id: 'bot-1', username: 'notrebot', bot: true } }),
        })
        yield* gateway.dispatch({ t: 'MESSAGE_CREATE', s: 3, d: messageCreate({ id: 'm-hook', channel: 't-1', content: 'hook', webhook: 'w-1' }) })
        yield* gateway.dispatch({ t: 'MESSAGE_CREATE', s: 4, d: messageCreate({ id: 'm-pin', channel: 't-1', content: '', type: 6 }) })
        yield* gateway.dispatch({ t: 'MESSAGE_CREATE', s: 5, d: messageCreate({ id: 'm-other', channel: 't-9', guild: 'guild-2', content: 'elsewhere' }) })
        yield* gateway.dispatch({ t: 'MESSAGE_CREATE', s: 6, d: messageCreate({ id: 'm-1', channel: 't-1', content: 'hello from discord' }) })
        const first = yield* nextMessage
        assert.deepStrictEqual(first, {
          id: 'm-1',
          guildId: 'guild-1',
          channelId: 't-1',
          authorId: 'discord-owner',
          authorName: 'owner',
          content: 'hello from discord',
        })
        assert.strictEqual(yield* Queue.size(received), 0, 'only the person’s message came through')
      }),
    ),
  )

  it.live('ends as dropped on a reconnect request or a plain close, so the caller reconnects', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const first = yield* session
        yield* first.gateway.reconnect
        const asked = yield* Fiber.await(first.fiber)
        assert.isTrue(Exit.isFailure(asked) && JSON.stringify(asked).includes('DiscordGatewayDropped'))
        const second = yield* session
        yield* second.gateway.close(1006)
        const closed = yield* Fiber.await(second.fiber)
        assert.isTrue(Exit.isFailure(closed) && JSON.stringify(closed).includes('DiscordGatewayDropped'))
      }),
    ),
  )

  it.live('ends as refused with the portal repair when Discord withholds the Message Content intent', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { gateway, fiber } = yield* session
        yield* gateway.close(4014)
        const exit = yield* Fiber.await(fiber)
        assert.isTrue(Exit.isFailure(exit))
        const text = JSON.stringify(exit)
        assert.include(text, 'DiscordGatewayRefused')
        assert.include(text, 'Message Content Intent')
        assert.notInclude(text, 'test-bot-token', 'no failure carries the token')
      }),
    ),
  )
})
