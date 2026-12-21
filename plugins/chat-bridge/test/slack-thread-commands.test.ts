import { assert, describe, it } from '@effect/vitest'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsList } from '@notrecode/runs/contracts'
import { slackAdapter } from '@notrecode/chat-slack'
import {
  commandBody,
  eventBody,
  fakeBot,
  fakeChannel,
  fakeSigningSecret,
  fakeSlack,
  fakeToken,
  signedFormHeaders,
  signedHeaders,
} from '@notrecode/chat-slack-test/fake-slack'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Redacted, Schedule, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { chatBridgeBind, chatBridgeBindings, chatBridgeEvents } from '../src/index.ts'
import { messagesOf, serving, session, textOf } from './harness.ts'

/**
 * Multiplayer M66 (VISION §6 item 24): Slack runs no app slash command inside a thread, so a mirrored Slack thread sets
 * its model, effort and profile with a reply that mentions the bot — `@notre model scripted/fast` — under the same rule
 * as Discord's `/model`, `/effort` and `/profile`: only a listed prompter changes them. The answer is private
 * (`chat.postEphemeral` in the thread), and the line is never mirrored as a message nor starts a turn.
 */
const timeout = 30_000

const script = (request: ModelRequest) => ({ text: [`route model=${request.model} effort=${request.reasoningEffort ?? 'none'}`] })

const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, check: (value: A) => boolean) =>
  effect.pipe(Effect.filterOrFail(check), Effect.retry({ times: 200, schedule: Schedule.spaced('50 millis') }), Effect.timeout('10 seconds'))

const decodeEphemeral = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ response_type: Schema.String, text: Schema.String })))

describe('thread commands in a mirrored Slack thread (M66)', () => {
  it.live(
    'a prompter sets model, effort and profile by mentioning the bot; another person is refused; nothing is mirrored',
    () =>
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const adapter = yield* slackAdapter({
          token: Redacted.make(fakeToken),
          signingSecret: Redacted.make(fakeSigningSecret),
          channelId: fakeChannel,
          baseUrl: slack.url,
        }).pipe(Effect.provide(FetchHttpClient.layer))
        yield* session(
          { sharing: true, adapter, prompters: ['U0ADA'], script, agents: [{ id: 'reviewer', systemPrompt: 'You are the reviewer.' }] },
          ({ kernel }) =>
            Effect.gen(function* () {
              const id = (yield* kernel.invoke(threadsCreate, { title: 'Slack routes' })).id
              const { binding } = yield* kernel.invoke(chatBridgeBind, { thread: id })
              const root = binding.place.split('/')[1]
              yield* serving(kernel)
              yield* eventually(
                Effect.sync(() => slack.calls.some(call => call.path === '/conversations.replies')),
                read => read,
              )
              const say = (user: string, text: string) =>
                Effect.gen(function* () {
                  const said = yield* slack.say({ user, text, thread: root })
                  const body = eventBody(said)
                  const answer = yield* kernel.invoke(chatBridgeEvents, { platform: 'slack', headers: yield* signedHeaders(body), body })
                  assert.strictEqual(answer.status, 200, 'acknowledged at once, as Slack asks')
                  return yield* slack.nextEphemeral
                })

              const model = yield* say('U0ADA', `<@${fakeBot}> model scripted/fast`)
              assert.strictEqual(model.user, 'U0ADA', 'only Ada reads it')
              assert.strictEqual(model.thread_ts, root, 'in the thread it was typed in')
              assert.strictEqual(model.text, 'Next turns here use scripted/fast.')
              assert.strictEqual((yield* say('U0ADA', `<@${fakeBot}> effort high`)).text, 'Next turns here use high.')
              assert.strictEqual((yield* say('U0ADA', `<@${fakeBot}> profile reviewer`)).text, 'Next turns here use reviewer.')
              const usage = yield* say('U0ADA', `<@${fakeBot}> model`)
              assert.include(usage.text, '@notrebot model &lt;id&gt;', 'a bare command says how to use it, escaped as Slack reads text')

              const refused = yield* say('U0GRACE', `<@${fakeBot}> model scripted/default`)
              assert.include(refused.text, 'chat-bridge.prompters', 'Grace is no prompter: refused privately')

              const route = (yield* kernel.invoke(chatBridgeBindings, {})).bindings.find(each => each.thread === id)?.route
              assert.deepStrictEqual(route, { model: 'scripted/fast', effort: 'high', agent: 'reviewer' })
              const mirrored = (yield* messagesOf(kernel, id)).map(textOf).filter(text => text.includes(fakeBot) || / (model|effort|profile) /u.test(text))
              assert.deepStrictEqual(mirrored, [], 'a thread command is not a message of the thread')
              assert.strictEqual((yield* kernel.invoke(runsList, { threadId: id, kind: 'agent.turn' })).length, 0, 'and starts no turn')

              // Typed as a slash command in the channel, the line says how to do it in the thread instead.
              const body = commandBody({ fake: slack, user: 'U0ADA', text: 'model scripted/fast' })
              const typed = yield* kernel.invoke(chatBridgeEvents, { platform: 'slack', headers: yield* signedFormHeaders(body), body })
              const said = decodeEphemeral(typed.body)
              assert.include(said.text, 'in the mirrored thread', 'the channel command points at the thread reply')
              assert.include(said.text, '@notrebot model', 'naming the bot as Slack shows it')
            }),
        )
      }),
    timeout,
  )
})
