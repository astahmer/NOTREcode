import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { runsApprove, runsGet, runsList, runsReject } from '@notrecode/runs/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Option, Ref, Schema } from 'effect'
import { chatBridgeBind } from '../src/index.ts'
import { serving, session } from './harness.ts'

/** A tool whose every call waits for a person: what makes a chat-started turn park. */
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

const owner = 'discord-owner'
const timeout = 20_000

const parked = () => ({
  script: deployThenAnswer(),
  plugins: [asks],
  agents: [{ id: 'deployer', systemPrompt: 'You deploy.', tools: ['fixture.deploy'] }],
  profile: 'deployer',
})

const say = (id: string) => ({ id, place: 'place-1', guild: 'guild-1', authorId: owner, authorName: owner, text: 'deploy it' })

describe('approving a chat-started turn from its buttons', () => {
  it.live(
    'a button press sends the digest of the call the ask was posted for',
    () =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<unknown>>([])
        const recorder = definePlugin({
          id: 'fixture-approval-inputs',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(runsApprove).observe({
              name: 'record-approve',
              tap: event => (event._tag === 'Started' ? Ref.update(seen, list => [...list, event.input]) : Effect.void),
            }),
            contribute(runsReject).observe({
              name: 'record-reject',
              tap: event => (event._tag === 'Started' ? Ref.update(seen, list => [...list, event.input]) : Effect.void),
            }),
          ]),
        })
        yield* session({ ...parked(), plugins: [asks, recorder] }, ({ kernel, chat }) =>
          Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'Deploys' })
            yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
            yield* chat.nextPost
            yield* serving(kernel)
            yield* chat.say(say('d-digest'))
            const ask = yield* chat.nextPost
            const run = (yield* kernel.invoke(runsList, { threadId: thread.id, kind: 'agent.turn' }))[0]
            assert.isDefined(run)
            const digest = (yield* kernel.invoke(runsGet, { runId: run.runId })).pendingApproval?.request?.digest
            assert.isDefined(digest)
            const approved = yield* chat.press({ id: 'p-digest', button: ask.buttons?.[0]?.id ?? '', place: 'place-1', authorId: owner })
            assert.strictEqual(approved._tag, 'Update')
            const Requested = Schema.Struct({ request: Schema.optionalKey(Schema.String) })
            const requests = (yield* Ref.get(seen)).map(input => {
              const decoded = Schema.decodeUnknownOption(Requested)(input)
              return Option.getOrUndefined(Option.map(decoded, value => value.request))
            })
            assert.deepStrictEqual(requests, [digest], 'the press carries the digest of the request the ask showed')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a parked turn posts Approve and Deny; a stranger’s press changes nothing, a prompter’s approves it as that person',
    () =>
      session(parked(), ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Deploys' })
          yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
          yield* chat.nextPost
          yield* serving(kernel)
          yield* chat.say(say('d-1'))
          const ask = yield* chat.nextPost
          assert.match(ask.text, /^The turn waits for a person's permission in notrecode: `notre runs approve [0-9a-f]{8}`/u)
          assert.include(ask.text, '> ', 'the line quotes what the run asks')
          const run = (yield* kernel.invoke(runsList, { threadId: thread.id, kind: 'agent.turn' }))[0]
          assert.isDefined(run)
          const key = (yield* kernel.invoke(runsGet, { runId: run.runId })).pendingApproval?.key ?? ''
          assert.deepStrictEqual(ask.buttons, [
            { id: `notre:run:${run.runId}:approve:${key}`, label: 'Approve', style: 'success' },
            { id: `notre:run:${run.runId}:deny:${key}`, label: 'Deny', style: 'danger' },
          ])

          const refused = yield* chat.press({ id: 'p-1', button: ask.buttons?.[0]?.id ?? '', place: 'place-1', authorId: 'stranger' })
          assert.strictEqual(refused._tag, 'Reply')
          assert.include(refused.text, 'chat-bridge.prompters')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: run.runId })).state, 'waitingApproval', 'a stranger answers nothing')

          const approved = yield* chat.press({ id: 'p-2', button: ask.buttons?.[0]?.id ?? '', place: 'place-1', authorId: owner })
          assert.strictEqual(approved._tag, 'Update')
          assert.match(approved.text, /^✅ Approved by @discord-owner\n> /u)
          const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
          assert.notStrictEqual(detail.state, 'waitingApproval')
          assert.strictEqual((yield* chat.nextPost).text.split('\n').at(-1), 'deployed', 'the resumed turn answers in the mirror')

          const again = yield* chat.press({ id: 'p-3', button: ask.buttons?.[1]?.id ?? '', place: 'place-1', authorId: owner })
          assert.deepStrictEqual(again, { _tag: 'Update', text: 'This permission request was already answered; `notre runs show` has the outcome.' })
        }),
      ),
    timeout,
  )

  it.live(
    'Deny rejects the wait and says who denied it',
    () =>
      session({ ...parked(), prompters: [owner, 'teammate'] }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Deploys' })
          yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
          yield* chat.nextPost
          yield* serving(kernel)
          yield* chat.say(say('d-2'))
          const ask = yield* chat.nextPost
          const denied = yield* chat.press({ id: 'p-4', button: ask.buttons?.[1]?.id ?? '', place: 'place-1', authorId: 'teammate' })
          assert.strictEqual(denied._tag, 'Update')
          assert.match(denied.text, /^❌ Denied by @teammate/u)
          const run = (yield* kernel.invoke(runsList, { threadId: thread.id, kind: 'agent.turn' }))[0]
          assert.notStrictEqual((yield* kernel.invoke(runsGet, { runId: run?.runId ?? '' })).state, 'waitingApproval')
        }),
      ),
    timeout,
  )
})
