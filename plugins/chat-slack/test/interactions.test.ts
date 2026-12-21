import { assert, describe, it } from '@effect/vitest'
import type { ChatChannelCommand, ChatPress, ChatPressAnswer } from '@notrecode/chat-bridge/contracts'
import { slackAdapter } from '@notrecode/chat-slack'
import { Deferred, Effect, Queue, Redacted } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { SlackInteractions } from '../src/interactions.ts'
import { commandBody, deliverForm, fakeChannel, fakeSigningSecret, fakeSlack, fakeToken, pressBody, signedFormHeaders } from './fake-slack.ts'

/**
 * Multiplayer M59 (D144 PROPOSED): Slack's buttons and slash commands, proved against a fake Slack on a loopback
 * socket. An approval goes out with Block Kit Approve and Deny buttons; a press and a `/notre` command arrive signed on
 * the same Request URL as events and are refused unsigned; a press is acknowledged at once and answered at its
 * `response_url`; a command's line comes back in the HTTP answer, privately.
 */
const adapterOn = (options: { readonly pressAnswer?: ChatPressAnswer; readonly commandAnswer?: (command: ChatChannelCommand) => Effect.Effect<string> } = {}) =>
  Effect.gen(function* () {
    const slack = yield* fakeSlack
    const adapter = yield* slackAdapter({
      token: Redacted.make(fakeToken),
      signingSecret: Redacted.make(fakeSigningSecret),
      channelId: fakeChannel,
      baseUrl: slack.url,
    }).pipe(Effect.provide(FetchHttpClient.layer))
    const presses = yield* Queue.unbounded<ChatPress>()
    const commands = yield* Queue.unbounded<ChatChannelCommand>()
    const listening = yield* Deferred.make<void>()
    yield* adapter.listen({
      guilds: [],
      places: Effect.succeed([]),
      ready: () => Deferred.succeed(listening, undefined).pipe(Effect.asVoid),
      message: () => Effect.void,
      command: () => Effect.succeed({ _tag: 'Reply', text: '' }),
      press: press => Effect.as(Queue.offer(presses, press), options.pressAnswer ?? { _tag: 'Update', text: '✅ Approved by **Ada Lovelace**' }),
      channelCommand: command =>
        Effect.flatMap(Queue.offer(commands, command), () =>
          options.commandAnswer === undefined ? Effect.succeed(`ran ${command.name}`) : options.commandAnswer(command),
        ),
    })
    yield* Deferred.await(listening)

    return {
      slack,
      adapter,
      nextPress: Queue.take(presses).pipe(Effect.timeout('4 seconds')),
      nextCommand: Queue.take(commands).pipe(Effect.timeout('4 seconds')),
    }
  })

describe('Slack buttons and slash commands (M59)', () => {
  it.live('posts a question with Approve and Deny buttons as Block Kit, its text kept as the fallback', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { slack, adapter } = yield* adapterOn()
        yield* adapter.post({
          place: `${fakeChannel}/1700000000.000100`,
          text: 'The turn waits for an approval <here>',
          buttons: [
            { id: 'notre:run:r1:approve:k1', label: 'Approve', style: 'success' },
            { id: 'notre:run:r1:deny:k1', label: 'Deny', style: 'danger' },
          ],
        })
        const posted = yield* slack.nextPost
        assert.strictEqual(posted.text, 'The turn waits for an approval &lt;here&gt;', 'the fallback is escaped like any line')
        assert.notInclude(posted.text, 'Answer this in NOTREcode')
        assert.deepStrictEqual(posted.blocks, [
          { type: 'section', text: { type: 'mrkdwn', text: 'The turn waits for an approval &lt;here&gt;' } },
          {
            type: 'actions',
            elements: [
              { type: 'button', action_id: 'notre-0', text: { type: 'plain_text', text: 'Approve' }, value: 'notre:run:r1:approve:k1', style: 'primary' },
              { type: 'button', action_id: 'notre-1', text: { type: 'plain_text', text: 'Deny' }, value: 'notre:run:r1:deny:k1', style: 'danger' },
            ],
          },
        ])
        yield* adapter.post({ place: `${fakeChannel}/1700000000.000100`, text: 'plain' })
        assert.isUndefined((yield* slack.nextPost).blocks, 'a line without buttons stays a plain post')
      }),
    ),
  )

  it.live('still posts a question whose text is past a section’s 3000 characters, shortened above its buttons', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { slack, adapter } = yield* adapterOn()
        // A reason quoting a long address: Slack refuses a whole message whose section passes 3000 characters.
        const reason = `> navigating to https://example.test/${'a'.repeat(4_000)} leaves this machine`
        yield* adapter.post({
          place: `${fakeChannel}/1700000000.000100`,
          text: `The turn waits for an approval in notrecode.\n${reason}`,
          buttons: [
            { id: 'notre:run:r1:approve:k1', label: 'Approve', style: 'success' },
            { id: 'notre:run:r1:deny:k1', label: 'Deny', style: 'danger' },
          ],
        })
        const posted = yield* slack.nextPost.pipe(Effect.timeout('4 seconds'))
        const section = JSON.stringify(posted.blocks?.[0])
        assert.include(section, 'The turn waits for an approval in notrecode.')
        assert.include(section, '…', 'shortened where it is cut')
        assert.include(JSON.stringify(posted.blocks?.[1]), 'notre:run:r1:approve:k1', 'the buttons still come with it')
      }),
    ),
  )

  it.live('hands a signed press to the bridge, acknowledges it at once and rewrites the message at its response_url', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { slack, adapter, nextPress } = yield* adapterOn()
        const receive = adapter.receive
        if (receive === undefined) return assert.fail('the Slack adapter takes deliveries')
        const asked = { channel: fakeChannel, ts: '1700000005.000100', thread_ts: '1700000001.000100', bot_id: 'B0BOT', text: 'approve?' }
        const body = pressBody({ fake: slack, user: 'U0ADA', message: asked, button: 'notre:run:r1:approve:k1' })
        const unsigned = yield* receive({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })
        assert.strictEqual(unsigned.status, 401, 'a press is signed like an event')
        const forged = yield* receive({ headers: yield* signedFormHeaders(body, { secret: 'not-the-secret' }), body })
        assert.strictEqual(forged.status, 401)
        const answer = yield* deliverForm(adapter, body)
        assert.deepStrictEqual([answer.status, answer.body], [200, ''], 'acknowledged before the bridge answers')
        const press = yield* nextPress
        assert.deepStrictEqual(press, {
          id: `trigger-${asked.ts}-U0ADA`,
          button: 'notre:run:r1:approve:k1',
          place: `${fakeChannel}/1700000001.000100`,
          authorId: 'U0ADA',
          authorName: 'Ada Lovelace',
        })
        const response = yield* slack.nextResponse
        assert.strictEqual(response.path, `/respond/${asked.ts}`)
        assert.deepStrictEqual(response.body, { replace_original: true, text: '✅ Approved by *Ada Lovelace*' }, 'the buttons go, the verdict stays')
      }),
    ),
  )

  it.live('answers a refused press privately, leaving the buttons for someone who may answer', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { slack, adapter } = yield* adapterOn({ pressAnswer: { _tag: 'Reply', text: 'Only the people this installation lets prompt here answer.' } })
        const asked = { channel: fakeChannel, ts: '1700000005.000100', thread_ts: '1700000001.000100', text: 'approve?' }
        yield* deliverForm(adapter, pressBody({ fake: slack, user: 'U0GRACE', message: asked, button: 'notre:run:r1:approve' }))
        const response = yield* slack.nextResponse
        assert.deepStrictEqual(response.body, {
          response_type: 'ephemeral',
          replace_original: false,
          text: 'Only the people this installation lets prompt here answer.',
        })
      }),
    ),
  )

  it.live('never answers at a response_url that is not Slack’s, and never hands another workspace’s press to the bridge', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { slack, adapter, nextPress } = yield* adapterOn()
        const asked = { channel: fakeChannel, ts: '1700000005.000100', thread_ts: '1700000001.000100', text: 'approve?' }
        const steered = yield* deliverForm(
          adapter,
          pressBody({ fake: slack, user: 'U0ADA', message: asked, button: 'notre:run:r1:approve', responseUrl: 'https://evil.example/collect' }),
        )
        assert.strictEqual(steered.status, 400)
        yield* deliverForm(adapter, pressBody({ fake: slack, user: 'U0ADA', message: asked, button: 'notre:run:r1:approve', team: 'T0OTHER' }))
        const response = yield* slack.nextResponse
        assert.deepStrictEqual(response.body, {
          response_type: 'ephemeral',
          replace_original: false,
          text: 'This Slack workspace is not the one this NOTREcode server bridges; nothing changed.',
        })
        assert.isTrue((yield* Effect.result(nextPress.pipe(Effect.timeout('300 millis'))))._tag === 'Failure', 'the bridge never saw it')
      }),
    ),
  )

  it.live('hands `/notre status` to the bridge and answers its line privately in the HTTP answer', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { slack, adapter, nextCommand } = yield* adapterOn()
        const receive = adapter.receive
        if (receive === undefined) return assert.fail('the Slack adapter takes deliveries')
        const body = commandBody({ fake: slack, user: 'U0ADA', text: 'profile  reviewer ' })
        assert.strictEqual((yield* receive({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })).status, 401)
        const answer = yield* deliverForm(adapter, body)
        assert.deepStrictEqual(answer, {
          status: 200,
          body: JSON.stringify({ response_type: 'ephemeral', text: 'ran profile' }),
          contentType: 'application/json',
        })
        const command = yield* nextCommand
        assert.deepStrictEqual(command, {
          id: `trigger-command-U0ADA-${'profile  reviewer '.length}`,
          name: 'profile',
          value: 'reviewer',
          channel: fakeChannel,
          guild: 'T0TEAM',
          authorId: 'U0ADA',
          authorName: 'Ada Lovelace',
        })
        const help = yield* deliverForm(adapter, commandBody({ fake: slack, user: 'U0ADA', text: 'deploy everything' }))
        assert.include(JSON.parse(help.body).text, '/notre bridge [title]', 'an unknown word gets the three commands')
      }),
    ),
  )

  it.live('acknowledges a slow command in time and sends its line to the response_url when it is ready', () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The command is slow until the test says it is done: it finishes only after Slack was acknowledged.
        const done = yield* Deferred.make<void>()
        const { slack, adapter } = yield* adapterOn({ commandAnswer: () => Effect.as(Deferred.await(done), 'Opened the mirror.') })
        const answer = yield* deliverForm(adapter, commandBody({ fake: slack, user: 'U0ADA', text: 'bridge Release notes' }))
        assert.deepStrictEqual(JSON.parse(answer.body), { response_type: 'ephemeral', text: 'Working on it; the answer follows here.' })
        yield* Deferred.succeed(done, undefined)
        const response = yield* slack.nextResponse
        assert.deepStrictEqual(response.body, { response_type: 'ephemeral', text: 'Opened the mirror.' })
      }),
    ),
  )
})

/**
 * Multiplayer M66: a reply that starts with the bot's mention and a thread command's name sets the thread's route and is
 * never mirrored. Model, effort and profile ids are one word, so a sentence that merely starts with the same word
 * ("@notre profile the slow endpoint") is a message to the thread, not a command swallowed with a private refusal.
 */
describe('a Slack thread command (M66)', () => {
  const bot = { id: 'U0BOT', name: 'notrebot' }

  it('reads the mention, a command name and one value word', () => {
    assert.deepStrictEqual(SlackInteractions.threadCommand('@U0BOT model scripted/fast', bot), { name: 'model', value: 'scripted/fast' })
    assert.deepStrictEqual(SlackInteractions.threadCommand('@notrebot Effort high ', bot), { name: 'effort', value: 'high' })
    assert.deepStrictEqual(SlackInteractions.threadCommand('@U0BOT profile', bot), { name: 'profile', value: '' })
  })

  it('leaves a sentence to the thread', () => {
    for (const text of ['@U0BOT profile the slow endpoint and tell me why', '@notrebot model this as a state machine', '@U0BOT effort it is'])
      assert.isUndefined(SlackInteractions.threadCommand(text, bot), text)
    assert.isUndefined(SlackInteractions.threadCommand('@U0ADA model x', bot), 'another person mentioned')
  })
})
