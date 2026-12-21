import { assert, describe, it } from '@effect/vitest'
import type { ChatChannelCommand, ChatInbound, ChatPress } from '@notrecode/chat-bridge/contracts'
import { slackAdapter } from '@notrecode/chat-slack'
import { makeSlackWebApi, respondToSlack } from '@notrecode/chat-slack/web-api'
import { Deferred, Effect, Queue, Redacted } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { commandBody, deliver, deliverForm, fakeChannel, fakeSigningSecret, fakeSlack, fakeTeam, fakeToken, pressBody } from './fake-slack.ts'

/**
 * PR #82 review, smaller item 1: the Slack workspace check failed open (a request naming no workspace, or any workspace
 * while the bot's own could not be read, reached the bridge) and a Slack call had no time limit. Proved against the fake
 * Slack on a loopback socket and against a client that never answers.
 */
const adapterOn = (token: string) =>
  Effect.gen(function* () {
    const slack = yield* fakeSlack
    const adapter = yield* slackAdapter({
      token: Redacted.make(token),
      signingSecret: Redacted.make(fakeSigningSecret),
      channelId: fakeChannel,
      baseUrl: slack.url,
    }).pipe(Effect.provide(FetchHttpClient.layer))
    const messages = yield* Queue.unbounded<ChatInbound>()
    const presses = yield* Queue.unbounded<ChatPress>()
    const commands = yield* Queue.unbounded<ChatChannelCommand>()
    const listening = yield* Deferred.make<void>()
    yield* adapter.listen({
      guilds: [],
      places: Effect.succeed([]),
      ready: () => Deferred.succeed(listening, undefined).pipe(Effect.asVoid),
      message: message => Queue.offer(messages, message).pipe(Effect.asVoid),
      command: () => Effect.succeed({ _tag: 'Reply', text: '' }),
      press: press => Effect.as(Queue.offer(presses, press), { _tag: 'Update', text: 'approved' }),
      channelCommand: command => Effect.as(Queue.offer(commands, command), `ran ${command.name}`),
    })
    yield* Deferred.await(listening)

    return { slack, adapter, messages, presses, commands }
  })

/** A press as Slack would send it with no workspace on it: `team` null and no `team_id` on the person. */
const pressNamingNoWorkspace = (body: string) => {
  const form = new URLSearchParams(body)
  const payload = JSON.parse(form.get('payload') ?? '{}')
  form.set('payload', JSON.stringify({ ...payload, team: null, user: { id: payload.user.id, name: payload.user.name } }))
  return form.toString()
}

const nothingWithin = <A, E>(take: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(take.pipe(Effect.timeout('300 millis'))), result => result._tag === 'Failure')

describe('the Slack workspace check fails closed (PR #82 review)', () => {
  it.live('drops a message and refuses a press and a command while the bot’s own workspace cannot be read', () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The fake answers `invalid_auth` to any other token, so `auth.test` fails and the workspace stays unknown.
        const { slack, adapter, messages, presses, commands } = yield* adapterOn('xoxb-revoked')
        yield* deliver(adapter, yield* slack.say({ user: 'U0ADA', text: 'from anywhere' }), 'T0ANYWHERE')
        assert.isTrue(yield* nothingWithin(Queue.take(messages)), 'a message never reaches the bridge while the workspace is unknown')

        const asked = { channel: fakeChannel, ts: '1700000005.000100', thread_ts: '1700000001.000100', text: 'approve?' }
        yield* deliverForm(adapter, pressBody({ fake: slack, user: 'U0ADA', message: asked, button: 'notre:run:r1:approve', team: 'T0ANYWHERE' }))
        const response = yield* slack.nextResponse
        assert.include(String(response.body.text), 'cannot confirm which Slack workspace it bridges')
        assert.isTrue(yield* nothingWithin(Queue.take(presses)), 'the bridge never saw the press')

        const answer = yield* deliverForm(adapter, commandBody({ fake: slack, user: 'U0ADA', text: 'status', team: 'T0ANYWHERE' }))
        assert.include(JSON.parse(answer.body).text, 'cannot confirm which Slack workspace it bridges')
        assert.isTrue(yield* nothingWithin(Queue.take(commands)), 'the bridge never saw the command')
      }),
    ),
  )

  it.live('refuses a press and a command that name no workspace, and still takes its own workspace’s', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { slack, adapter, messages, presses, commands } = yield* adapterOn(fakeToken)
        const asked = { channel: fakeChannel, ts: '1700000005.000100', thread_ts: '1700000001.000100', text: 'approve?' }
        yield* deliverForm(adapter, pressNamingNoWorkspace(pressBody({ fake: slack, user: 'U0ADA', message: asked, button: 'notre:run:r1:approve' })))
        assert.strictEqual((yield* slack.nextResponse).body.text, 'This Slack workspace is not the one this NOTREcode server bridges; nothing changed.')
        assert.isTrue(yield* nothingWithin(Queue.take(presses)))

        const unnamed = new URLSearchParams(commandBody({ fake: slack, user: 'U0ADA', text: 'status' }))
        unnamed.delete('team_id')
        const refused = yield* deliverForm(adapter, unnamed.toString())
        assert.strictEqual(JSON.parse(refused.body).text, 'This Slack workspace is not the one this NOTREcode server bridges; nothing changed.')
        assert.isTrue(yield* nothingWithin(Queue.take(commands)))

        // Its own workspace still works: the check refuses only what it cannot vouch for.
        yield* deliverForm(adapter, pressBody({ fake: slack, user: 'U0ADA', message: asked, button: 'notre:run:r1:approve' }))
        assert.strictEqual((yield* Queue.take(presses).pipe(Effect.timeout('4 seconds'))).button, 'notre:run:r1:approve')
        const ran = yield* deliverForm(adapter, commandBody({ fake: slack, user: 'U0ADA', text: 'status' }))
        assert.strictEqual(JSON.parse(ran.body).text, 'ran status')
        yield* deliver(adapter, yield* slack.say({ user: 'U0ADA', text: 'hello' }), fakeTeam)
        assert.strictEqual((yield* Queue.take(messages).pipe(Effect.timeout('4 seconds'))).text, 'hello')
      }),
    ),
  )
})

describe('a Slack call has a time limit (PR #82 review)', () => {
  /** A network where Slack accepts the connection and never answers. */
  const silent = HttpClient.make(() => Effect.never)

  it.live('fails a Web API call that gets no answer with a timeout naming what it waited for', () =>
    Effect.gen(function* () {
      const api = yield* makeSlackWebApi({ token: Redacted.make(fakeToken), baseUrl: 'http://slack.invalid', timeout: '50 millis' })
      const error = yield* Effect.flip(api.authTest.pipe(Effect.timeout('3 seconds')))
      assert.strictEqual(error._tag, 'SlackRequestFailed')
      if (error._tag !== 'SlackRequestFailed') return
      assert.strictEqual(error.code, 'timeout')
      assert.include(error.message, 'check the Slack bot token: Slack did not answer within')
      assert.include(error.hint, 'slow or down')
    }).pipe(Effect.provideService(HttpClient.HttpClient, silent)),
  )

  it.live('fails an answer at a response_url that gets no answer', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(respondToSlack('http://slack.invalid/respond/x', { text: 'hi' }, '50 millis').pipe(Effect.timeout('3 seconds')))
      assert.strictEqual(error._tag, 'SlackRequestFailed')
      if (error._tag !== 'SlackRequestFailed') return
      assert.strictEqual(error.code, 'timeout')
    }).pipe(Effect.provideService(HttpClient.HttpClient, silent)),
  )
})
