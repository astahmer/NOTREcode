import { assert, describe, it } from '@effect/vitest'
import type { ChatAdapter, ChatInbound } from '@notrecode/chat-bridge/contracts'
import { slackAdapter } from '@notrecode/chat-slack'
import { SlackEvents } from '@notrecode/chat-slack/events'
import { Effect, Queue, Redacted, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { deliver, eventBody, fakeBot, fakeChannel, fakePicture, fakeSigningSecret, fakeSlack, fakeTeam, fakeToken, signedHeaders } from './fake-slack.ts'

/**
 * Multiplayer M57 (D140 PROPOSED): Slack as a chat-bridge platform, proved against a fake Slack on a loopback socket.
 * Events arrive signed with the app's signing secret and are refused otherwise; a thread is `<channel>/<root ts>`; a
 * post goes into the same thread with Slack's markup escaped; names and pictures come from `users.info`.
 */
const adapterOn = Effect.gen(function* () {
  const slack = yield* fakeSlack
  const adapter = yield* slackAdapter({
    token: Redacted.make(fakeToken),
    signingSecret: Redacted.make(fakeSigningSecret),
    channelId: fakeChannel,
    baseUrl: slack.url,
  }).pipe(Effect.provide(FetchHttpClient.layer))
  const inbound = yield* Queue.unbounded<ChatInbound>()
  const listen = adapter.listen({
    guilds: [],
    places: Effect.succeed([]),
    ready: () => Effect.void,
    message: message => Queue.offer(inbound, message).pipe(Effect.asVoid),
    command: () => Effect.succeed({ _tag: 'Reply', text: '' }),
    press: () => Effect.succeed({ _tag: 'Reply', text: '' }),
  })

  return { slack, adapter, listen, nextInbound: Queue.take(inbound).pipe(Effect.timeout('4 seconds')), inbound }
})

const receiveOf = (adapter: ChatAdapter) => {
  const receive = adapter.receive
  if (receive === undefined) throw new Error('the Slack adapter takes deliveries')
  return receive
}

describe('Slack chat adapter', () => {
  it('keeps a person’s post that carries a file, as Discord keeps the text of one with an attachment', () => {
    assert.isTrue(SlackEvents.isPersonPost({ user: 'U0ADA', subtype: 'file_share' }), 'text with a file is still what they said')
    assert.isTrue(SlackEvents.isPersonPost({ user: 'U0ADA', subtype: 'thread_broadcast' }))
    assert.isFalse(SlackEvents.isPersonPost({ user: 'U0ADA', subtype: 'channel_join' }))
    assert.isFalse(SlackEvents.isPersonPost({ user: 'U0ADA', subtype: 'file_share', bot_id: 'B0BOT' }), 'a bot sharing a file is still a bot')
  })

  it.live('refuses a delivery that is unsigned, signed with another secret, or signed more than five minutes ago', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { adapter, slack } = yield* adapterOn
        const receive = receiveOf(adapter)
        const body = eventBody(yield* slack.say({ user: 'U0ADA', text: 'hi' }))
        const unsigned = yield* receive({ headers: {}, body })
        assert.deepStrictEqual([unsigned.status, unsigned.body], [401, 'the request carries no Slack signature'])
        const forged = yield* receive({ headers: yield* signedHeaders(body, { secret: 'not-the-secret' }), body })
        assert.deepStrictEqual([forged.status, forged.body], [401, 'the Slack signature does not match this app’s signing secret'])
        const replayed = yield* receive({ headers: yield* signedHeaders(body, { secondsAgo: 301 }), body })
        assert.deepStrictEqual([replayed.status, replayed.body], [401, 'the request was signed more than five minutes ago'])
        const tampered = yield* receive({ headers: yield* signedHeaders(body), body: body.replace('hi', 'rm -rf') })
        assert.strictEqual(tampered.status, 401, 'the signature covers the exact body')
        assert.strictEqual((yield* receive({ headers: yield* signedHeaders(body, { secondsAgo: 290 }), body })).status, 200)
      }),
    ),
  )

  it.live('answers the Request URL handshake with its challenge, only once signed', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { adapter } = yield* adapterOn
        const receive = receiveOf(adapter)
        const body = JSON.stringify({ token: 'x', challenge: 'c-3po', type: 'url_verification' })
        assert.strictEqual((yield* receive({ headers: {}, body })).status, 401)
        const answer = yield* receive({ headers: yield* signedHeaders(body), body })
        assert.deepStrictEqual(answer, { status: 200, body: JSON.stringify({ challenge: 'c-3po' }), contentType: 'application/json' })
      }),
    ),
  )

  it.live('hands a person’s message over named by users.info with their picture; bots, edits and other workspaces are dropped', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { adapter, slack, listen, nextInbound, inbound } = yield* adapterOn
        yield* listen
        const root = yield* slack.say({ user: 'U0ADA', text: 'start here' })
        yield* deliver(adapter, { channel: fakeChannel, ts: '1700000500.000100', bot_id: 'B0BOT', user: fakeBot, text: 'the bridge’s own line' })
        yield* deliver(adapter, { channel: fakeChannel, ts: '1700000501.000100', subtype: 'message_changed', text: 'an edit' })
        yield* deliver(adapter, { channel: fakeChannel, ts: '1700000502.000100', user: 'U0EVE', text: 'from elsewhere' }, 'T0OTHER')
        const reply = yield* slack.say({ user: 'U0ADA', text: 'see <https://example.com|the docs> &amp; ping <@U0BOT> &lt;3', thread: root.ts })
        assert.strictEqual((yield* deliver(adapter, reply)).status, 200)
        const message = yield* nextInbound
        assert.deepStrictEqual(message, {
          id: `${fakeChannel}/${reply.ts}`,
          place: `${fakeChannel}/${root.ts}`,
          guild: fakeTeam,
          authorId: 'U0ADA',
          authorName: 'Ada Lovelace',
          text: 'see the docs (https://example.com) & ping @U0BOT <3',
          authorAvatar: `${slack.url}/avatars/U0ADA.png`,
        })
        assert.strictEqual(yield* Queue.size(inbound), 0, 'the bot’s post, the edit and the other workspace never reached the bridge')
        const grace = yield* slack.say({ user: 'U0GRACE', text: 'top level' })
        yield* deliver(adapter, grace)
        const top = yield* nextInbound
        assert.deepStrictEqual(
          [top.place, top.authorName, top.authorAvatar],
          [fakeChannel, 'Grace Hopper', undefined],
          'Slack’s generated picture is no picture',
        )
        yield* deliver(adapter, yield* slack.say({ user: 'U0ADA', text: 'again', thread: root.ts }))
        yield* nextInbound
        assert.strictEqual(slack.calls.filter(call => call.path === '/users.info' && call.params.user === 'U0ADA').length, 1, 'a person is read once')
      }),
    ),
  )

  it.live('opens a thread under a root post, posts into it with Slack’s markup escaped, and reads its replies after a cursor', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { adapter, slack } = yield* adapterOn
        const opened = yield* adapter.openThread({ name: 'Fix <the> parser' })
        const root = yield* slack.nextPost
        assert.strictEqual(root.text, '*Fix &lt;the&gt; parser*')
        assert.deepStrictEqual(opened, {
          place: `${fakeChannel}/${root.ts}`,
          channel: fakeChannel,
          guild: fakeTeam,
          url: `https://notre.slack.test/archives/${fakeChannel}/p${root.ts.replace('.', '')}`,
        })
        const posted = yield* adapter.post({ place: opened.place, text: '**default**\nHey <!channel> & <@U0ADA>' })
        const line = yield* slack.nextPost
        assert.deepStrictEqual([line.thread_ts, line.text], [root.ts, '*default*\nHey &lt;!channel&gt; &amp; &lt;@U0ADA&gt;'], 'no @channel, no ping')
        assert.strictEqual(posted.id, `${fakeChannel}/${line.ts}`)
        const postCall = slack.calls.find(call => call.path === '/chat.postMessage' && call.body.thread_ts !== undefined)
        assert.deepInclude(postCall?.body, { unfurl_links: false, unfurl_media: false })
        const first = yield* slack.say({ user: 'U0ADA', text: 'one', thread: root.ts })
        const second = yield* slack.say({ user: 'U0GRACE', text: 'two', thread: root.ts })
        const read = yield* adapter.history({ place: opened.place, guild: fakeTeam, after: posted.id }).pipe(Stream.runCollect)
        assert.deepStrictEqual(
          read.map(message => [message.id, message.authorName, message.text]),
          [
            [`${fakeChannel}/${first.ts}`, 'Ada Lovelace', 'one'],
            [`${fakeChannel}/${second.ts}`, 'Grace Hopper', 'two'],
          ],
        )
        const after = yield* adapter.history({ place: opened.place, guild: fakeTeam, after: `${fakeChannel}/${first.ts}` }).pipe(Stream.runCollect)
        assert.deepStrictEqual(
          after.map(message => message.text),
          ['two'],
        )
        assert.isTrue(slack.calls.every(call => call.path.startsWith('/avatars/') || call.authorization === `Bearer ${fakeToken}`))
      }),
    ),
  )

  it.live('reads a picture only from Slack’s image hosts or its own API origin, never with the bot token', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { adapter, slack } = yield* adapterOn
        const avatar = adapter.avatar
        assert.isDefined(avatar)
        if (avatar === undefined) return
        assert.deepStrictEqual(yield* avatar({ user: 'U0ADA', key: `${slack.url}/avatars/U0ADA.png` }), fakePicture)
        assert.isUndefined(yield* avatar({ user: 'U0ADA', key: 'http://169.254.169.254/latest/meta-data' }), 'no fetch outside Slack')
        assert.isUndefined(yield* avatar({ user: 'U0ADA', key: 'not an address' }))
        assert.isFalse(
          slack.calls.some(call => call.path.startsWith('/avatars/')),
          'the picture request is not a Web API call',
        )
      }),
    ),
  )

  it.live('reports ready with the bot and workspace, or a refused token with its repair; takeover says why there is none', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { adapter, listen } = yield* adapterOn
        assert.strictEqual((yield* adapter.connection).state, 'connecting')
        yield* listen
        const ready = yield* adapter.connection.pipe(
          Effect.filterOrFail(connection => connection.state === 'ready'),
          Effect.retry({ times: 40 }),
          Effect.delay('25 millis'),
        )
        assert.deepInclude(ready, { platform: 'slack', bot: 'notrebot', guild: fakeTeam, channel: fakeChannel, problem: null })
        assert.deepStrictEqual(yield* adapter.channels, [{ channel: fakeChannel, name: 'notrecode', guild: fakeTeam, guildName: 'Notre Slack' }])
        assert.deepStrictEqual(yield* adapter.owners, [])
        const takeover = yield* Effect.flip(adapter.takeover)
        assert.include(takeover.hint, '/chat-bridge/events/slack')
        const slack = yield* fakeSlack
        const refused = yield* slackAdapter({
          token: Redacted.make('xoxb-wrong'),
          signingSecret: Redacted.make(fakeSigningSecret),
          channelId: fakeChannel,
          baseUrl: slack.url,
        }).pipe(Effect.provide(FetchHttpClient.layer))
        const failed = yield* Effect.flip(refused.openThread({ name: 'x' }))
        assert.include(failed.hint, 'notre secrets set SLACK_BOT_TOKEN')
        assert.deepInclude(yield* refused.connection, { state: 'refused' })
      }),
    ),
  )
})

describe('Slack markup', () => {
  it('reads mentions, channels, links and escapes as plain text, and writes the bridge’s line escaped', () => {
    assert.strictEqual(SlackEvents.plainText('<@U1> in <#C1|general>: <!here> <https://a.test> &lt;b&gt;'), '@U1 in #general: @here https://a.test <b>')
    assert.strictEqual(SlackEvents.slackText('**Ada** said <!everyone> & left'), '*Ada* said &lt;!everyone&gt; &amp; left')
  })

  it('reads a user group by its handle once, and a date by its fallback text', () => {
    assert.strictEqual(SlackEvents.plainText('ping <!subteam^S0123|@team> and <!subteam^S0456>'), 'ping @team and @subteam')
    assert.strictEqual(SlackEvents.plainText('due <!date^1392734382^{date}|Feb 18, 2014>'), 'due Feb 18, 2014')
  })
})
