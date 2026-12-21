import { assert, describe, it } from '@effect/vitest'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { runsGet, runsList } from '@notrecode/runs/contracts'
import { slackAdapter } from '@notrecode/chat-slack'
import {
  commandBody,
  eventBody,
  fakeChannel,
  fakeSigningSecret,
  fakeSlack,
  type FakeSlack,
  fakeToken,
  pressBody,
  signedFormHeaders,
  signedHeaders,
} from '@notrecode/chat-slack-test/fake-slack'
import { threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { Effect, Redacted, Schedule, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { chatBridgeBindings, chatBridgeBind, chatBridgeChannelsList, chatBridgeEvents, chatBridgeGuests, chatBridgePause } from '../src/index.ts'
import { serving, session } from './harness.ts'

/**
 * Multiplayer M59 (D144 PROPOSED), end to end against a fake Slack: an approval asked in a bridged Slack thread carries
 * Approve and Deny buttons. A press comes back signed through `chatBridge.events`; the same rule as Discord's buttons
 * decides it — a bridge guest never approves, a listed prompter does, as that person — and the message then says who
 * answered. `/notre bridge|status|profile` answer privately in the channel.
 */
const timeout = 30_000

const fixtureDeploy = defineOperation({
  id: 'fixture.deploy',
  kind: 'mutation',
  description: 'Deploys the fixture. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ deployed: Schema.Boolean }),
})

const asks = definePlugin({
  id: 'fixture-asks',
  version: '1.0.0',
  operations: [fixtureDeploy],
  setup: Effect.succeed([
    exposeTools({ name: 'fixture-asks', entries: [{ _tag: 'Tool', operation: fixtureDeploy.id, title: 'Deploy the fixture' }] }),
    contribute(fixtureDeploy).admit({ name: 'ask-before-deploy', guard: () => Effect.succeed(Verdict.ask('deploying needs a person.')) }),
    contribute(fixtureDeploy).impl({ name: 'deploy', run: () => Effect.succeed({ deployed: true }) }),
  ]),
})

/** The first model call deploys; every later one answers, so an approved turn ends with text. */
const deployThenAnswer = () => {
  let calls = 0
  return () => (calls++ === 0 ? { toolCalls: [{ name: 'fixture_deploy', params: {} }] } : { text: ['deployed'] })
}

const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, check: (value: A) => boolean) =>
  effect.pipe(Effect.filterOrFail(check), Effect.retry({ times: 200, schedule: Schedule.spaced('50 millis') }), Effect.timeout('10 seconds'))

const slackOn = Effect.gen(function* () {
  const slack = yield* fakeSlack
  const adapter = yield* slackAdapter({
    token: Redacted.make(fakeToken),
    signingSecret: Redacted.make(fakeSigningSecret),
    channelId: fakeChannel,
    baseUrl: slack.url,
  }).pipe(Effect.provide(FetchHttpClient.layer))

  return { slack, adapter }
})

/** Slack delivering a signed form (a press or a command) to the server's route, which hands it to `chatBridge.events`. */
const deliverForm = (kernel: KernelShape, body: string) =>
  Effect.flatMap(signedFormHeaders(body), headers => kernel.invoke(chatBridgeEvents, { platform: 'slack', headers, body }))

/** `/notre <text>` typed by `user`, answered as the ephemeral line Slack shows them. */
const command = (kernel: KernelShape, slack: FakeSlack, user: string, text: string, channel?: string) =>
  Effect.gen(function* () {
    const answer = yield* deliverForm(kernel, commandBody({ fake: slack, user, text, ...(channel === undefined ? {} : { channel }) }))
    assert.strictEqual(answer.status, 200)
    const said = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ response_type: Schema.String, text: Schema.String })))(answer.body)
    assert.strictEqual(said.response_type, 'ephemeral', 'only its author reads it')

    return said.text
  })

describe('Slack buttons and slash commands on the bridge (M59)', () => {
  it.live(
    'an approval in a Slack thread carries buttons; a guest’s press changes nothing, a prompter’s approves and the message says who',
    () =>
      Effect.gen(function* () {
        const { slack, adapter } = yield* slackOn
        yield* session(
          {
            sharing: true,
            adapter,
            prompters: ['U0ADA'],
            script: deployThenAnswer(),
            plugins: [asks],
            agents: [{ id: 'deployer', systemPrompt: 'You deploy.', tools: ['fixture.deploy'] }],
            profile: 'deployer',
          },
          ({ kernel }) =>
            Effect.gen(function* () {
              const id = (yield* kernel.invoke(threadsCreate, { title: 'Deploys' })).id
              const { binding } = yield* kernel.invoke(chatBridgeBind, { thread: id })
              const root = binding.place.split('/')[1]
              yield* serving(kernel)
              yield* eventually(
                Effect.sync(() => slack.calls.some(call => call.path === '/conversations.replies')),
                read => read,
              )
              yield* kernel.invoke(chatBridgeGuests, { thread: id, rights: 'comment' })

              const asked = yield* slack.say({ user: 'U0ADA', text: 'deploy it', thread: root })
              const body = eventBody(asked)
              yield* kernel.invoke(chatBridgeEvents, { platform: 'slack', headers: yield* signedHeaders(body), body })
              const ask = yield* eventually(
                Effect.sync(() => slack.messages.find(message => message.blocks !== undefined)),
                found => found !== undefined,
              )
              if (ask === undefined) return assert.fail('the approval was posted with buttons')
              assert.strictEqual(ask.thread_ts, root, 'in the mirrored thread')
              assert.match(ask.text, /^The turn waits for an approval in notrecode/u)
              const run = (yield* kernel.invoke(runsList, { threadId: id, kind: 'agent.turn' }))[0]
              if (run === undefined) return assert.fail('the turn ran')
              const key = (yield* kernel.invoke(runsGet, { runId: run.runId })).pendingApproval?.key ?? ''
              const values = JSON.stringify(ask.blocks)
              assert.include(values, `notre:run:${run.runId}:approve:${key}`)
              assert.include(values, `notre:run:${run.runId}:deny:${key}`)

              // Grace comments as a guest first: admitted to the thread, still no prompter.
              const comment = yield* slack.say({ user: 'U0GRACE', text: 'looks risky', thread: root })
              const commentBody = eventBody(comment)
              yield* kernel.invoke(chatBridgeEvents, { platform: 'slack', headers: yield* signedHeaders(commentBody), body: commentBody })
              const approve = `notre:run:${run.runId}:approve:${key}`
              const unsigned = yield* kernel.invoke(chatBridgeEvents, {
                platform: 'slack',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: pressBody({ fake: slack, user: 'U0ADA', message: ask, button: approve }),
              })
              assert.strictEqual(unsigned.status, 401, 'an unsigned press answers nothing')

              const refused = yield* deliverForm(kernel, pressBody({ fake: slack, user: 'U0GRACE', message: ask, button: approve }))
              assert.strictEqual(refused.status, 200)
              const refusal = yield* slack.nextResponse
              assert.strictEqual(refusal.body.response_type, 'ephemeral', 'only Grace reads why')
              assert.strictEqual(refusal.body.replace_original, false, 'the buttons stay for someone who may answer')
              assert.include(String(refusal.body.text), 'chat-bridge.prompters')
              assert.strictEqual((yield* kernel.invoke(runsGet, { runId: run.runId })).state, 'waitingApproval', 'a guest approves nothing')

              yield* deliverForm(kernel, pressBody({ fake: slack, user: 'U0ADA', message: ask, button: approve }))
              const verdict = yield* slack.nextResponse
              assert.strictEqual(verdict.body.replace_original, true, 'the message is rewritten for everyone, its buttons gone')
              assert.match(String(verdict.body.text), /^✅ Approved by Ada Lovelace\n&gt; /u)
              const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
              assert.notStrictEqual(detail.state, 'waitingApproval')
              yield* eventually(
                Effect.sync(() => slack.messages.some(message => message.thread_ts === root && message.text.endsWith('deployed'))),
                found => found,
              )
            }),
        )
      }).pipe(Effect.scoped),
    timeout,
  )

  it.live(
    '`/notre status`, `/notre profile` and `/notre bridge` answer privately; only a prompter sets the profile or opens a mirror',
    () =>
      Effect.gen(function* () {
        const { slack, adapter } = yield* slackOn
        yield* session({ adapter, prompters: ['U0ADA'], agents: [{ id: 'reviewer', systemPrompt: 'You review.' }] }, ({ kernel }) =>
          Effect.gen(function* () {
            yield* serving(kernel)

            const status = yield* command(kernel, slack, 'U0GRACE', 'status')
            assert.include(status, 'listens in this channel')
            assert.include(status, 'You may not start a turn here')
            assert.include(status, 'agent profile default')
            assert.include(status, 'Mirrors in this channel: 0')

            const refusedProfile = yield* command(kernel, slack, 'U0GRACE', 'profile reviewer')
            assert.include(refusedProfile, 'chat-bridge.prompters')
            assert.strictEqual((yield* kernel.invoke(chatBridgeChannelsList, {})).channels[0]?.profile ?? null, null, 'nothing changed')
            assert.include(yield* command(kernel, slack, 'U0ADA', 'profile nope'), 'Pick one of: default, reviewer')
            assert.include(yield* command(kernel, slack, 'U0ADA', 'profile reviewer'), 'New threads in this channel run as reviewer')
            const listed = (yield* kernel.invoke(chatBridgeChannelsList, {})).channels[0]
            assert.deepStrictEqual([listed?.channel, listed?.profile, listed?.platform], [fakeChannel, 'reviewer', 'slack'])
            assert.include(yield* command(kernel, slack, 'U0GRACE', 'profile'), 'run as the agent profile reviewer')

            assert.include(yield* command(kernel, slack, 'U0GRACE', 'bridge Release notes'), 'chat-bridge.prompters')
            assert.strictEqual((yield* kernel.invoke(chatBridgeBindings, {})).bindings.length, 0, 'a guest opens no mirror')
            assert.include(yield* command(kernel, slack, 'U0ADA', 'bridge Release notes', 'C0ELSEWHERE'), 'does not listen in this channel')

            const opened = yield* command(kernel, slack, 'U0ADA', 'bridge Release notes')
            const bindings = (yield* kernel.invoke(chatBridgeBindings, {})).bindings
            assert.strictEqual(bindings.length, 1)
            const binding = bindings[0]
            if (binding === undefined) return assert.fail('a mirror opened')
            assert.strictEqual(binding.platform, 'slack')
            assert.include(opened, binding.url, 'the answer links the new Slack thread')
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: binding.thread })).title, 'Release notes')
            assert.isDefined(
              slack.messages.find(message => message.text === '*Release notes*' && message.thread_ts === undefined),
              'the mirror opened under a root post named after it',
            )
            assert.include(yield* command(kernel, slack, 'U0GRACE', 'status'), 'Mirrors in this channel: 1')

            yield* kernel.invoke(chatBridgePause, { channel: fakeChannel })
            assert.include(yield* command(kernel, slack, 'U0ADA', 'bridge Another'), 'paused')
            assert.include(yield* command(kernel, slack, 'U0ADA', 'status'), 'Paused here')
          }),
        )
      }).pipe(Effect.scoped),
    timeout,
  )
})
