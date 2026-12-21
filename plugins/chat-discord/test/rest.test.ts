import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, Stream } from 'effect'
import { fakeDiscord } from './fake-rest.ts'

describe('discord rest', () => {
  it.live('pages Discord history oldest first and filters bot and webhook messages', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const message = (id: number) => ({ id: String(id), channel_id: '10', type: 0, content: `message ${id}`, author: { id: '42', username: 'owner' } })
        const firstPage = Array.from({ length: 100 }, (_, index) => message(110 - index))
        const { rest, calls } = yield* fakeDiscord([
          { status: 200, body: firstPage },
          { status: 200, body: [message(113), { ...message(112), webhook_id: '1' }, { ...message(111), author: { ...message(111).author, bot: true } }] },
        ])
        const messages = yield* rest.history({ channelId: '10', guildId: '5', after: '10' }).pipe(Stream.runCollect)
        assert.deepStrictEqual(
          messages.map(message => message.id),
          [...Array.from({ length: 100 }, (_, index) => String(11 + index)), '113'],
        )
        assert.include(calls[0]?.path, 'after=10')
        assert.include(calls[1]?.path, 'after=110')
      }),
    ),
  )
  it.live('opens a public week-long thread in the channel, then posts into it with every mention disabled', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { rest, calls } = yield* fakeDiscord([{ status: 201, body: { id: 'thread-1' } }])
        const thread = yield* rest.startThread({ channelId: 'channel-1', name: 'Fix the parser' })
        assert.strictEqual(thread.id, 'thread-1')
        yield* rest.send({ channelId: thread.id, content: '@everyone look' })
        assert.deepStrictEqual(calls[0], {
          method: 'POST',
          path: '/channels/channel-1/threads',
          authorization: 'Bot test-bot-token',
          body: { name: 'Fix the parser', type: 11, auto_archive_duration: 10_080 },
        })
        assert.deepStrictEqual(calls[1]?.body, { content: '@everyone look', allowed_mentions: { parse: [] } })
        assert.strictEqual(calls[1]?.path, '/channels/thread-1/messages')
      }),
    ),
  )

  it.live('posts buttons as one action row whose custom ids come back in the press', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { rest, calls } = yield* fakeDiscord([])
        yield* rest.send({
          channelId: 'thread-1',
          content: 'The turn waits for an approval',
          buttons: [
            { id: 'notre:run:r-1:approve', label: 'Approve', style: 'success' },
            { id: 'notre:run:r-1:deny', label: 'Deny', style: 'danger' },
          ],
        })
        assert.deepStrictEqual(calls[0]?.body, {
          content: 'The turn waits for an approval',
          allowed_mentions: { parse: [] },
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 3, label: 'Approve', custom_id: 'notre:run:r-1:approve' },
                { type: 2, style: 4, label: 'Deny', custom_id: 'notre:run:r-1:deny' },
              ],
            },
          ],
        })
      }),
    ),
  )

  it.live('waits out a 429 for Discord’s retry_after, then delivers once', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { rest, calls } = yield* fakeDiscord([{ status: 429, body: { retry_after: 0.01, global: false, message: 'You are being rate limited.' } }])
        const sent = yield* rest.send({ channelId: 'thread-1', content: 'hi' })
        assert.strictEqual(sent.id, 'id-2')
        assert.strictEqual(calls.length, 2)
      }),
    ),
  )

  it.live('cuts a message to Discord’s 2,000 characters instead of failing it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { rest, calls } = yield* fakeDiscord([])
        yield* rest.send({ channelId: 'thread-1', content: 'x'.repeat(2_500) })
        const body = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String }))(calls[0]?.body)
        assert.strictEqual(body.content.length, 2_000)
      }),
    ),
  )

  it.live('refuses a missing permission with the invite-and-grant repair, never the token', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { rest } = yield* fakeDiscord([{ status: 403, body: { code: 50_001, message: 'Missing Access' } }])
        const error = yield* Effect.flip(rest.send({ channelId: 'channel-1', content: 'hi' }))
        assert.strictEqual(error._tag, 'DiscordRequestFailed')
        assert.include(error.message, '403 (code 50001, Missing Access)')
        assert.include(error.hint, 'Invite the bot')
        assert.notInclude(`${error.message} ${error.hint}`, 'test-bot-token')
      }),
    ),
  )

  it.live('reads who owns the bot: the application owner, or every member of its team', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const solo = yield* fakeDiscord([{ status: 200, body: { id: 'app-1', owner: { id: 'owner-1' }, team: null } }])
        assert.deepStrictEqual((yield* solo.rest.application).owners, ['owner-1'])
        assert.strictEqual(solo.calls[0]?.path, '/oauth2/applications/@me')
        const team = yield* fakeDiscord([
          { status: 200, body: { id: 'app-1', owner: { id: 'team-user' }, team: { members: [{ user: { id: 'member-1' } }, { user: { id: 'member-2' } }] } } },
        ])
        assert.deepStrictEqual((yield* team.rest.application).owners, ['member-1', 'member-2'])
      }),
    ),
  )

  it.live('starts a thread from a top-level message, which makes that message its first line', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { rest, calls } = yield* fakeDiscord([{ status: 201, body: { id: 'thread-9' } }])
        const thread = yield* rest.startThread({ channelId: 'channel-1', name: 'Fix the flaky test', fromMessage: 'message-9' })
        assert.strictEqual(thread.id, 'thread-9')
        assert.strictEqual(calls[0]?.path, '/channels/channel-1/messages/message-9/threads')
        assert.deepStrictEqual(calls[0]?.body, { name: 'Fix the flaky test', auto_archive_duration: 10_080 })
      }),
    ),
  )

  it.live('reads a moved thread’s earlier messages with the post that opened it first, which Discord keeps in the parent channel (M60)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const person = { id: '42', username: 'owner' }
        const { rest, calls } = yield* fakeDiscord([
          // The thread's own history, newest first: a reply, the bot's answer, and Discord's empty starter line pointing at the post.
          {
            status: 200,
            body: [
              { id: '304', channel_id: 'message-9', type: 0, content: 'and the upgrade steps', author: person },
              { id: '303', channel_id: 'message-9', type: 0, content: 'Answered by B.', author: { id: 'bot-1', username: 'notre', bot: true } },
              {
                id: '302',
                channel_id: 'message-9',
                type: 21,
                content: '',
                author: { id: 'bot-1', username: 'notre', bot: true },
                message_reference: { channel_id: 'channel-1', message_id: 'message-9', guild_id: 'guild-1' },
              },
            ],
          },
          { status: 200, body: { id: 'message-9', channel_id: 'channel-1', type: 0, content: 'Plan the release notes', author: person } },
        ])
        const earlier = yield* rest.earlier({ channelId: 'message-9', before: '305', limit: 50 })
        assert.deepStrictEqual(
          earlier.map(each => `${each.authorName}${each.bot ? ' (bot)' : ''}: ${each.text}`),
          ['owner: Plan the release notes', 'notre (bot): Answered by B.', 'owner: and the upgrade steps'],
        )
        assert.include(calls[0]?.path, '/channels/message-9/messages?before=305')
        assert.strictEqual(calls[1]?.path, '/channels/channel-1/messages/message-9')
      }),
    ),
  )

  it.live('a starter post that cannot be read leaves the rest of the earlier messages (M60)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const person = { id: '42', username: 'owner' }
        const { rest } = yield* fakeDiscord([
          {
            status: 200,
            body: [
              { id: '304', channel_id: 'message-9', type: 0, content: 'still here', author: person },
              {
                id: '302',
                channel_id: 'message-9',
                type: 21,
                content: '',
                author: person,
                message_reference: { channel_id: 'channel-1', message_id: 'message-9' },
              },
            ],
          },
          { status: 404, body: { code: 10008, message: 'Unknown Message' } },
        ])
        const earlier = yield* rest.earlier({ channelId: 'message-9', before: '305', limit: 50 })
        assert.deepStrictEqual(
          earlier.map(each => each.text),
          ['still here'],
        )
      }),
    ),
  )
})
