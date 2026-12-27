import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type AgentInfo, agentRun, agentsGet, agentSteer } from '@notrecode/agent-loop'
import { agentExternalAccount } from '@notrecode/agent-runtime-contracts/accounts'
import type { AccountChoice } from '@notrecode/runtime-contracts/account-choice'
import { contribute } from '@notrecode/kernel/contribution'
import { localParticipant, withInvocation } from '@notrecode/kernel/invocation'
import { runsGet } from '@notrecode/runs'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesSend, ModelChanges, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Ref, Schema } from 'effect'
import { sessionMarkerKind } from '@notrecode/agent-runtime-contracts/ids'
import { messagesOf, partsOf, scratch, session } from './harness.ts'
import { configSet, threadSettings } from './thread-settings.ts'

const pinned = (id: string, account: AccountChoice, harness = 'claude-code'): AgentInfo => ({
  id,
  description: 'Runs as the accounts it names.',
  harness,
  model: null,
  account,
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit',
  maxSteps: null,
  isDefault: false,
})

const agents = [
  pinned('one-account', { ids: ['work'], rest: 'stop' }),
  pinned('two-accounts', { ids: ['work', 'spare'], rest: 'stop' }),
  pinned('codex-account', 'cx-work', 'codex'),
  {
    ...pinned('api-agent', 'api-key'),
    harness: null,
    model: 'scripted/default',
    fallbacks: [
      { model: 'claude-code/claude-opus-5-5', account: 'work', harness: 'claude-code', enabled: false },
      { model: 'claude-code/claude-opus-5-5', account: 'spare', harness: 'claude-code' },
    ],
  },
]

type Request = typeof agentExternalAccount.input.Type

/** Records what each turn asks the account plugin for, and leases the account it required, else `ambient`. */
const accountsAsked = (asked: Ref.Ref<ReadonlyArray<Pick<Request, 'requiredAccount' | 'accounts'>>>) =>
  definePlugin({
    id: 'fixture-agent-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount],
    setup: Effect.succeed([
      contribute(agentsGet).around({
        name: 'pinned',
        band: 'policy',
        wrap: next => input => {
          const found = agents.find(agent => agent.id === input.id)
          return found === undefined ? next(input) : Effect.succeed(found)
        },
      }),
      contribute(agentExternalAccount).impl({
        name: 'lease',
        run: ({ requiredAccount, accounts }) =>
          Ref.update(asked, all => [
            ...all,
            { ...(requiredAccount === undefined ? {} : { requiredAccount }), ...(accounts === undefined ? {} : { accounts }) },
          ]).pipe(Effect.as({ account: requiredAccount ?? accounts?.ids[0] ?? 'ambient', environment: {} })),
      }),
    ]),
  })

/** Leases the CLI's own login and decides the model, as the account plugin does when the turn names none. */
const leaseDeciding = (model: string) =>
  definePlugin({
    id: 'fixture-agent-account-model',
    version: '1.0.0',
    operations: [agentExternalAccount],
    setup: Effect.succeed([contribute(agentExternalAccount).impl({ name: 'lease', run: () => Effect.succeed({ account: null, environment: {}, model }) })]),
  })

/** The model each session marker recorded: a turn that named none still says what ran. */
const recordedModels = (messages: ReadonlyArray<Parameters<typeof partsOf>[0][number]>) =>
  partsOf(messages).flatMap(part =>
    part._tag === 'Extension' && part.kind === sessionMarkerKind && typeof part.data === 'object' && part.data !== null && 'model' in part.data
      ? [String(part.data.model)]
      : [],
  )

type Asked = Pick<Request, 'requiredAccount' | 'accounts'>
type Named = Pick<typeof agentRun.input.Type, 'profile' | 'route'>

/** Each turn, on a thread of its own, first asks the account plugin for what its agent and its route name. */
const eachAsks = (turns: ReadonlyArray<readonly [Named, Asked]>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
    yield* session(
      { ...dirs, mode: 'claude', plugins: [accountsAsked(asked)] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        for (const [named, expected] of turns) {
          yield* Ref.set(asked, [])
          const thread = yield* kernel.invoke(threadsCreate, { title: 'pinned' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
          const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true, ...named })
          assert.strictEqual(turn.state, 'completed')
          assert.deepStrictEqual((yield* Ref.get(asked))[0], expected)
        }
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('a CLI turn that carries an agent', () => {
  // The account plugin decides the model when a thread, a wake or a resumed session names none, and the turn records it:
  // the model is handed to the CLI and written on the session marker, so nothing runs a model nobody can name afterwards.
  it.live(
    'a turn that names no model runs the one the account plugin decided, and records it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { ...dirs, mode: 'claude', plugins: [leaseDeciding('claude-opus-5-6')] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'unnamed' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
            assert.strictEqual(turn.state, 'completed')
            assert.deepStrictEqual(recordedModels(yield* messagesOf(thread.id)), ['claude-opus-5-6'])
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One fake CLI start, plus the first boot of a worker.
    30_000,
  )

  it.live(
    'runs as the accounts the agent is set to use, another CLI’s account never',
    () =>
      eachAsks([
        [{ profile: 'one-account' }, { requiredAccount: 'work' }],
        [{ profile: 'two-accounts' }, { accounts: { ids: ['work', 'spare'], rest: 'stop' } }],
        [{ profile: 'codex-account' }, {}],
      ]),
    // Three fake CLI starts, plus the first boot of a worker.
    30_000,
  )

  it.live(
    'runs as the account named for the turn before the agent’s; a model picked with no account keeps the agent’s',
    () => {
      const model = 'claude-code/claude-opus-5-5'

      return eachAsks([
        [{ profile: 'one-account', route: { model, account: null, effort: null } }, { requiredAccount: 'work' }],
        [{ profile: 'one-account', route: { model, account: 'spare', effort: null } }, { requiredAccount: 'spare' }],
      ])
    },
    // Two fake CLI starts, plus the first boot of a worker.
    30_000,
  )

  // Ask sfp94rvk: the thread says which account took the turn and why the ones before it were skipped.
  it.live(
    'a turn moved to a CLI fallback runs as that fallback’s account and says why once',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const asked = yield* Ref.make<ReadonlyArray<Pick<Request, 'requiredAccount' | 'accounts'>>>([])
        yield* session(
          { ...dirs, mode: 'claude', plugins: [accountsAsked(asked)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'moved' })
            const go = Effect.gen(function* () {
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
              const turn = yield* kernel.invoke(agentRun, {
                threadId: thread.id,
                agent: 'claude-code',
                profile: 'api-agent',
                model: 'claude-code/claude-opus-5-5',
                movedFrom: { model: 'scripted/default', why: 'api-key spent until 2027-01-01T00:00Z' },
                wait: true,
              })
              assert.strictEqual(turn.state, 'completed')
            })
            yield* go
            yield* go
            // One start may ask for its lease more than once: every ask names the fallback's account.
            assert.deepStrictEqual([...new Set((yield* Ref.get(asked)).map(ask => ask.requiredAccount))], ['spare'])
            const moves = ModelChanges.changesOf(yield* messagesOf(thread.id)).filter(change => change.reason === 'failover')
            assert.deepStrictEqual(
              moves.map(move => [move.from?.model, move.detail]),
              [['scripted/default', 'runs on spare; api-key spent until 2027-01-01T00:00Z']],
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two fake CLI starts, plus the first boot of a worker.
    30_000,
  )

  it.live(
    'mail queued behind a named route keeps its account when the turn ends',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
        yield* session(
          { ...dirs, mode: 'claude', plugins: [threadSettings(), accountsAsked(asked)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'mail' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
            const route = { model: 'claude-code/claude-opus-5-5', account: 'spare', effort: null }
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, route, wait: true })
            const second = yield* kernel.invoke(agentSteer, { runId: first.runId, text: 'follow up' }).pipe(
              withInvocation({
                participant: { id: 'mail:sender', kind: 'automation', onBehalfOf: localParticipant },
                scope: { thread: thread.id },
                correlationId: 'mail',
              }),
            )
            const run = yield* kernel.invoke(runsGet, { runId: second.runId })
            assert.containsSubset(run.input, { account: 'spare', model: route.model })
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The scratch server boots and starts two CLI turns.
    30_000,
  )

  it.live(
    'an account a call named holds for that turn only; one a person picked holds for every later turn',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const asked = yield* Ref.make<ReadonlyArray<Pick<Request, 'requiredAccount' | 'accounts'>>>([])
        yield* session(
          { ...dirs, mode: 'claude', plugins: [threadSettings(), accountsAsked(asked)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const model = 'claude-code/claude-opus-5-5'
            const spare = { model, account: 'spare', effort: null } as const
            const turnOf = (thread: string, route?: typeof agentRun.input.Type.route) =>
              Effect.gen(function* () {
                yield* Ref.set(asked, [])
                yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'go' }] })
                const turn = yield* kernel.invoke(agentRun, { threadId: thread, wait: true, ...(route === undefined ? {} : { route }) })
                assert.strictEqual(turn.state, 'completed')

                return (yield* Ref.get(asked))[0]
              })
            const keeping = (route: Schema.Json) =>
              Effect.gen(function* () {
                const thread = yield* kernel.invoke(threadsCreate, { title: 'route' })
                yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })

                return thread.id
              })
            const named = yield* kernel.invoke(threadsCreate, { title: 'named' })
            assert.deepStrictEqual(yield* turnOf(named.id, spare), { requiredAccount: 'spare' })
            assert.deepStrictEqual(yield* turnOf(named.id), {}, 'the next turn follows the account chosen for the thread, then the priorities')

            const remembered = yield* keeping(spare)
            assert.deepStrictEqual(yield* turnOf(remembered), {}, 'an account kept from before, picked by nobody')
            assert.deepStrictEqual(yield* turnOf(remembered, spare), {}, 'a composer sends the kept route back with every turn')

            const person = yield* keeping({ ...spare, pickedBy: 'person' })
            assert.deepStrictEqual(yield* turnOf(person), { requiredAccount: 'spare' })
            assert.deepStrictEqual(yield* turnOf(person, spare), { requiredAccount: 'spare' })
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Six fake CLI starts, plus the first boot of a worker.
    40_000,
  )

  it.live(
    'asks to stay on the account whose cache its last turn wrote, also when its thread keeps an account nobody picked',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const asked = yield* Ref.make<ReadonlyArray<Pick<Request, 'requiredAccount' | 'warmAccount'>>>([])
        const leases = definePlugin({
          id: 'fixture-warm-account',
          version: '1.0.0',
          operations: [agentExternalAccount],
          setup: Effect.succeed([
            contribute(agentExternalAccount).impl({
              name: 'lease',
              run: ({ requiredAccount, warmAccount }) =>
                Ref.update(asked, all => [
                  ...all,
                  { ...(requiredAccount === undefined ? {} : { requiredAccount }), ...(warmAccount === undefined ? {} : { warmAccount }) },
                ]).pipe(Effect.as({ account: 'spare', environment: {} })),
            }),
          ]),
        })
        yield* session(
          { ...dirs, mode: 'claude', plugins: [threadSettings(), leases] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const kept = { model: 'claude-code/claude-sonnet-4-5', account: 'spare', effort: null }
            for (const route of [null, kept]) {
              yield* Ref.set(asked, [])
              const thread = yield* kernel.invoke(threadsCreate, { title: 'warm' })
              if (route !== null) yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
              for (const text of ['cache-call:2/0/40000', 'cache-call:2/40000/500']) {
                yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })
                const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
                assert.strictEqual(turn.state, 'completed')
              }
              assert.deepStrictEqual(yield* Ref.get(asked), [{}, { warmAccount: 'spare' }], route === null ? 'no route' : 'an account nobody picked')
            }
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Four fake CLI starts, plus the first boot of a worker.
    30_000,
  )
})
