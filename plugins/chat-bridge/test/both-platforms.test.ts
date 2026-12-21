import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { slackAdapter } from '@notrecode/chat-slack'
import {
  commandBody,
  eventBody,
  fakeChannel,
  fakeSigningSecret,
  fakeSlack,
  fakeTeam,
  fakeToken,
  signedFormHeaders,
  signedHeaders,
} from '@notrecode/chat-slack-test/fake-slack'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Redacted, Schedule, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { chatBridgeBind, chatBridgeBindings, chatBridgeChannelsAvailable, chatBridgeChannelsSet, chatBridgeEvents, chatBridgeStatus } from '../src/index.ts'
import { messagesOf, serving, session, textOf } from './harness.ts'

/**
 * Multiplayer M59 (D145 PROPOSED): Discord and Slack bridged at once on one installation. One router, one store; each
 * binding says its platform, so each listener reads and answers only its own mirrors and each mirror's lines go to the
 * platform it was opened on. A fake Slack on a loopback socket and the in-memory Discord stand in for both.
 */
const timeout = 30_000

const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, check: (value: A) => boolean) =>
  effect.pipe(Effect.filterOrFail(check), Effect.retry({ times: 200, schedule: Schedule.spaced('50 millis') }), Effect.timeout('10 seconds'))

describe('Discord and Slack bridged together (M59)', () => {
  it.live(
    'each platform’s mirror hears and answers only on its own platform; status shows both connections',
    () =>
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const onSlack = yield* slackAdapter({
          token: Redacted.make(fakeToken),
          signingSecret: Redacted.make(fakeSigningSecret),
          channelId: fakeChannel,
          baseUrl: slack.url,
        }).pipe(Effect.provide(FetchHttpClient.layer))
        yield* session({ alongside: [onSlack], prompters: ['discord-owner', 'U0ADA'] }, ({ kernel, chat }) =>
          Effect.gen(function* () {
            const onDiscord = yield* kernel.invoke(threadsCreate, { title: 'On Discord' })
            const viaSlack = yield* kernel.invoke(threadsCreate, { title: 'On Slack' })
            const discordBinding = (yield* kernel.invoke(chatBridgeBind, { thread: onDiscord.id })).binding
            const slackBinding = (yield* kernel.invoke(chatBridgeBind, { thread: viaSlack.id, platform: 'slack' })).binding
            assert.deepStrictEqual([discordBinding.platform, discordBinding.place], ['discord', 'place-1'], 'the first platform listed is the default')
            assert.strictEqual(slackBinding.platform, 'slack')
            const root = slackBinding.place.split('/')[1]
            assert.strictEqual(slackBinding.place, `${fakeChannel}/${root}`)
            assert.deepStrictEqual(
              chat.opened.map(each => each.name),
              ['On Discord'],
              'the Slack mirror opened nothing on Discord',
            )
            assert.deepStrictEqual(
              (yield* kernel.invoke(chatBridgeBindings, {})).bindings.map(each => each.platform),
              ['discord', 'slack'],
            )

            const state = yield* kernel.invoke(chatBridgeStatus, {})
            assert.strictEqual(state.connection.platform, 'discord')
            assert.deepStrictEqual(
              state.connections?.map(each => each.platform),
              ['discord', 'slack'],
            )
            assert.strictEqual(state.bindings, 2)
            const available = (yield* kernel.invoke(chatBridgeChannelsAvailable, {})).channels.map(each => each.channel)
            assert.includeMembers(available, ['channel-1', fakeChannel], 'the channels both bots can post in')

            yield* serving(kernel)
            yield* eventually(
              Effect.sync(() => slack.calls.some(call => call.path === '/conversations.replies' && call.params.ts === root)),
              read => read,
            )
            assert.isFalse(
              slack.calls.some(call => call.path === '/conversations.replies' && call.params.ts !== root),
              'Slack is never asked to read the Discord mirror',
            )
            assert.notInclude(chat.historyReads, slackBinding.place, 'Discord is never asked to read the Slack mirror')

            // A line written in each NOTREcode thread goes only to its own platform.
            yield* kernel.invoke(messagesSend, { thread: onDiscord.id, parts: [{ _tag: 'Text', text: 'for discord only' }] })
            yield* kernel.invoke(messagesSend, { thread: viaSlack.id, parts: [{ _tag: 'Text', text: 'for slack only' }] })
            yield* eventually(
              Effect.sync(() => slack.messages.some(message => message.text.includes('for slack only'))),
              found => found,
            )
            yield* eventually(
              Effect.sync(() => chat.posts.some(post => post.text.includes('for discord only'))),
              found => found,
            )
            assert.isFalse(
              slack.messages.some(message => message.text.includes('for discord only')),
              'nothing Discord-bound reaches Slack',
            )
            assert.isFalse(
              chat.posts.some(post => post.text.includes('for slack only')),
              'nothing Slack-bound reaches Discord',
            )

            // Each platform's person starts a turn in their own mirror, answered there.
            const post = yield* slack.say({ user: 'U0ADA', text: 'what does the parser do?', thread: root })
            const body = eventBody(post)
            assert.strictEqual((yield* kernel.invoke(chatBridgeEvents, { platform: 'slack', headers: yield* signedHeaders(body), body })).status, 200)
            yield* eventually(
              Effect.sync(() => slack.messages.some(message => message.thread_ts === root && message.text.endsWith('parser fixed'))),
              found => found,
            )
            yield* chat.say({ id: 'd-1', place: 'place-1', guild: 'guild-1', authorId: 'discord-owner', authorName: 'owner', text: 'and on discord?' })
            yield* eventually(
              Effect.sync(() => chat.posts.some(post => post.place === 'place-1' && post.text.endsWith('parser fixed'))),
              found => found,
            )
            assert.isFalse(
              chat.posts.some(each => each.place === slackBinding.place),
              'Discord is never asked to post into the Slack thread',
            )
            const slackSide = (yield* messagesOf(kernel, viaSlack.id)).map(textOf)
            assert.include(slackSide, 'Ada Lovelace (Slack): what does the parser do?')
            const discordSide = (yield* messagesOf(kernel, onDiscord.id)).map(textOf)
            assert.include(discordSide, 'owner (Discord): and on discord?')
            assert.isFalse(discordSide.some(text => text.includes('what does the parser do?')))

            // Slack's channel commands answer on Slack; Discord pushes nothing over HTTP.
            const command = commandBody({ fake: slack, user: 'U0ADA', text: 'status' })
            const said = yield* kernel.invoke(chatBridgeEvents, { platform: 'slack', headers: yield* signedFormHeaders(command), body: command })
            const line = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ text: Schema.String })))(said.body).text
            assert.include(line, 'Mirrors in this channel: 1')
            assert.include(line, 'You may start a turn here')
            const discordEvents = yield* kernel.invoke(chatBridgeEvents, { platform: 'discord', headers: {}, body: '{}' })
            assert.strictEqual(discordEvents.status, 404)
            assert.strictEqual(slackBinding.guild, fakeTeam)
          }),
        )
      }).pipe(Effect.scoped),
    timeout,
  )

  it.live(
    'a channel set up while Slack ran alone stays Slack’s once Discord is bridged first beside it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-chat-bridge-both-' }), 'home')
        const slack = yield* fakeSlack
        const onSlack = yield* slackAdapter({
          token: Redacted.make(fakeToken),
          signingSecret: Redacted.make(fakeSigningSecret),
          channelId: fakeChannel,
          baseUrl: slack.url,
        }).pipe(Effect.provide(FetchHttpClient.layer))
        const agents = [{ id: 'reviewer', systemPrompt: 'You review.' }]
        // Slack alone: its configured channel gets a profile, so it has a row, written with no platform before M59.
        yield* session({ adapter: onSlack, home, agents }, ({ kernel }) => kernel.invoke(chatBridgeChannelsSet, { channel: fakeChannel, profile: 'reviewer' }))
        // Then `chat-bridge.platforms: ["discord","slack"]`: Discord is first, the default for binds.
        yield* session({ alongside: [onSlack], home, agents, prompters: ['U0ADA'] }, ({ kernel }) =>
          Effect.gen(function* () {
            yield* serving(kernel)
            const command = commandBody({ fake: slack, user: 'U0ADA', text: 'status' })
            const said = yield* kernel.invoke(chatBridgeEvents, { platform: 'slack', headers: yield* signedFormHeaders(command), body: command })
            const line = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ text: Schema.String })))(said.body).text
            assert.include(line, 'The bridge listens in this channel', 'the Slack channel is still heard on Slack')
            assert.include(line, 'agent profile reviewer', 'with the profile set while Slack ran alone')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
