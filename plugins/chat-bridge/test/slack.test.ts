import { assert, describe, it } from '@effect/vitest'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { slackAdapter } from '@notrecode/chat-slack'
import { eventBody, fakeChannel, fakeSigningSecret, fakeSlack, fakeTeam, fakeToken, signedHeaders } from '@notrecode/chat-slack-test/fake-slack'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Redacted, Schedule, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { chatBridgeBind, chatBridgeEvents, chatBridgeGuests, chatBridgeThread } from '../src/index.ts'
import { messagesOf, serving, session, textOf } from './harness.ts'

/**
 * Multiplayer M57 (D140 PROPOSED), end to end against a fake Slack: a thread bridged to a Slack thread; a person's post
 * there arrives as a signed Events API delivery through `chatBridge.events`, admits them as the guest
 * `bridge:slack:<member id>` under the same guests switch as Discord's, and the agent answers in the same Slack thread.
 * Their Slack display name and picture land on the guest's profile.
 */
const timeout = 25_000

const Profile = Schema.Struct({ name: Schema.String, avatar: Schema.NullOr(Schema.Struct({ mediaType: Schema.String })) })
const profileOf = (kernel: KernelShape, participant: string) =>
  Effect.map(kernel.invokeEncoded('participants.get', { participant }), Schema.decodeUnknownSync(Profile))

const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, check: (value: A) => boolean) =>
  effect.pipe(Effect.filterOrFail(check), Effect.retry({ times: 160, schedule: Schedule.spaced('50 millis') }), Effect.timeout('8 seconds'))

describe('the bridge on Slack (M57)', () => {
  it.live(
    'a Slack guest’s post is a signed event; they are admitted as bridge:slack:<id>, named and pictured, and answered in the same thread',
    () =>
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const adapter = yield* slackAdapter({
          token: Redacted.make(fakeToken),
          signingSecret: Redacted.make(fakeSigningSecret),
          channelId: fakeChannel,
          baseUrl: slack.url,
        }).pipe(Effect.provide(FetchHttpClient.layer))
        yield* session({ sharing: true, adapter }, ({ kernel }) =>
          Effect.gen(function* () {
            const thread = (yield* kernel.invoke(threadsCreate, { title: 'Slack guests' })).id
            const { binding } = yield* kernel.invoke(chatBridgeBind, { thread })
            const root = slack.messages.find(message => message.text === '*Slack guests*')
            assert.isDefined(root, 'the mirror opened under a root post named after the thread')
            assert.strictEqual(binding.place, `${fakeChannel}/${root?.ts}`)
            yield* serving(kernel)
            // Once Slack said who the bot is, the bridge reads what the mirror missed while it was away: a post made
            // before that read would arrive as catch-up, which waits for a person instead of starting a turn.
            yield* eventually(
              Effect.sync(() => slack.calls.some(call => call.path === '/conversations.replies')),
              read => read,
            )
            const state = yield* kernel.invoke(chatBridgeThread, { thread })
            assert.strictEqual(state.platform, 'slack')
            assert.isTrue(state.guestsSwitch)
            yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })

            const post = yield* slack.say({ user: 'U0ADA', text: 'what does the parser do?', thread: root?.ts })
            const body = eventBody(post)
            const forged = yield* kernel.invoke(chatBridgeEvents, {
              platform: 'slack',
              headers: { 'X-Slack-Signature': 'v0=00', 'X-Slack-Request-Timestamp': '1' },
              body,
            })
            assert.strictEqual(forged.status, 401, 'an unsigned delivery never reaches the thread')
            const delivered = yield* kernel.invoke(chatBridgeEvents, { platform: 'slack', headers: yield* signedHeaders(body), body })
            assert.strictEqual(delivered.status, 200)

            const answer = yield* eventually(
              Effect.sync(() => slack.messages.find(message => message.bot_id !== undefined && message.text.includes('parser fixed'))),
              found => found !== undefined,
            )
            assert.strictEqual(answer?.thread_ts, root?.ts, 'the agent answers in the same Slack thread')
            const guest = 'bridge:slack:U0ADA'
            const asked = (yield* messagesOf(kernel, thread)).find(message => textOf(message).includes('what does the parser do?'))
            assert.strictEqual(asked?.author.id, guest)
            const profile = yield* eventually(profileOf(kernel, guest), each => each.avatar !== null)
            assert.deepStrictEqual(profile, { name: 'Ada Lovelace', avatar: { mediaType: 'image/png' } })
            assert.notInclude(answer?.text ?? '', '**', 'Markdown bold is written as Slack’s own')
            assert.strictEqual(binding.guild, fakeTeam)
          }),
        )
      }).pipe(Effect.scoped),
    timeout,
  )
})
