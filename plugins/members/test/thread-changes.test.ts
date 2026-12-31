import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { membersAdd, orgsCreate, threadsShare } from '@notrecode/members/contracts'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { runsGet } from '@notrecode/runs/contracts'
import { builtin, Runtime, server } from '@notrecode/runtime'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'

/**
 * Changing a thread's agent or budget needs the right to steer that thread; what holds beyond one thread needs an admin.
 * alice is a member, bob a viewer, dave an admin, erin nobody there, and a guest was invited to alice's thread.
 */
const root = human('local')
const alice = human('alice')
const bob = human('bob')
const dave = human('dave')
const erin = human('erin')
const guest = human('guest:inv:1')
const agentOf = (person: Invocation) => agent('agent:default', { onBehalfOf: person.participant })
const job: Invocation = { participant: { id: 'automation:sweep', kind: 'automation' }, scope: {}, correlationId: 'sweep' }
const missing = 'thread-that-never-was'
const token = 'token-of-alice-0123456789'

const models = builtin({
  id: 'models',
  description: 'Scripted models.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  plugins: () => [modelsPlugin(), scriptedModels({ turns: [{ toolCalls: [{ name: 'budgets_list', params: {} }] }, { text: ['done'] }] })],
})

/** One running server on a scratch home; `use` calls it as each person. `off` are the built-ins a person switched off. */
const boot = <A, E, R>(use: Effect.Effect<A, E, R>, off: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-members-' })
    const config: Schema.Json = {
      // Who may change a thread is asked here, not whether a person must confirm it.
      approvals: { mode: 'full-access' },
      server: {
        host: '127.0.0.1',
        port: 0,
        expose: ['@default', '@ui', '@admin'],
        tokens: [{ token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } }],
      },
      plugins: {
        builtin: {
          ...Object.fromEntries(off.map(id => [id, { enabled: false }])),
          budgets: { enabled: true },
          members: { enabled: true, config: { defaultVisibility: 'private' } },
          'agent-loop': {
            enabled: true,
            config: {
              defaultModel: 'scripted/default',
              agents: [{ id: 'worker', systemPrompt: 'WORKER', model: 'scripted/default', tools: ['budgets.list'] }],
            },
          },
        },
      },
    }
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(config))

    return yield* use.pipe(
      Effect.provide(
        server({
          project: null,
          pluginLoad: 'off',
          builtins: distribution => withConfigBuiltin([...distribution, models]),
        }).pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home, NOTRECODE_SECRET_ALICE: token } }))),
          Layer.provide(NodeServices.layer),
        ),
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, NodeServices.layer)))

const Refusal = Schema.Struct({ _tag: Schema.String, reason: Schema.optionalKey(Schema.String) })

/** `done`, or why not. */
const calls = Effect.gen(function* () {
  const kernel = yield* Kernel
  const read = (who: Invocation, operation: string, input: Schema.Json = {}) => kernel.invokeEncoded(operation, input).pipe(withInvocation(who))
  const answer = (who: Invocation, operation: string, input: Schema.Json) =>
    read(who, operation, input).pipe(
      Effect.match({
        onSuccess: () => 'done',
        onFailure: error => {
          const known = Option.getOrUndefined(Schema.decodeUnknownOption(Refusal)(error))
          return known?._tag === 'OperationDenied' ? (known.reason ?? '') : (known?._tag ?? String(error))
        },
      }),
    )

  return { kernel, read, answer }
})

const scene = Effect.gen(function* () {
  const { kernel, read, answer } = yield* calls
  yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
  for (const [participant, role] of [
    ['alice', 'member'],
    ['bob', 'viewer'],
    ['dave', 'admin'],
  ] as const)
    yield* kernel.invoke(membersAdd, { org: 'acme', participant, role }).pipe(withInvocation(root))
  const mine = (yield* kernel.invoke(threadsCreate, { title: 'Alice’s' }).pipe(withInvocation(alice))).id
  const theirs = (yield* kernel.invoke(threadsCreate, { title: 'Dave’s' }).pipe(withInvocation(dave))).id
  yield* kernel.invoke(threadsShare, { thread: mine, with: 'bob', rights: ['read'] }).pipe(withInvocation(alice))
  yield* kernel.invoke(threadsShare, { thread: mine, with: 'guest:inv:*', rights: ['read', 'steer'] }).pipe(withInvocation(alice))

  return { kernel, read, answer, mine, theirs }
})

const budget = (id: string, subject: string, limit = 5): Schema.Json => ({ id, scope: 'thread', subject, metric: 'calls', limit, window: 'day' })
const forAll = (id: string): Schema.Json => ({ id, scope: 'installation', metric: 'calls', limit: 5, window: 'day' })
const everyone = forAll('everyone')
const setting = 'agent-presets.preset'
const admins = 'only an owner or admin'

/** Every call that changes a thread's agent or its budget `id`. */
const threadCalls = (thread: string, id: string): ReadonlyArray<readonly [string, Schema.Json]> => [
  ['agentPresets.set', { threadId: thread, preset: 'reviewer' }],
  ['config.set', { key: setting, value: 'reviewer', thread }],
  ['config.unset', { key: setting, thread }],
  ['budgets.set', { budget: budget(id, thread, 9) }],
  ['budgets.override', { id }],
  ['budgets.resume', { id }],
  ['budgets.remove', { id, confirm: true }],
]
/** Every call that changes the default agent or a budget beyond one thread. */
const wideCalls = (mine: string): ReadonlyArray<readonly [string, Schema.Json]> => [
  ['agentPresets.set', { preset: 'reviewer' }],
  ['agentPresets.disable', { id: 'reviewer' }],
  ['agentPresets.enable', { id: 'reviewer' }],
  ['agentPresets.create', { preset: { id: 'made', name: 'Made', description: 'made', instructions: 'Made for a test.', model: 'scripted/default' } }],
  ['budgets.set', { budget: everyone }],
  ['budgets.set', { budget: { id: 'project', scope: 'project', subject: 'site', metric: 'calls', limit: 5, window: 'day' } }],
  ['budgets.set', { budget: { id: 'each', scope: 'thread', metric: 'calls', limit: 5, window: 'day' } }],
  // Its own thread, under the id of a budget that holds for everyone.
  ['budgets.set', { budget: budget('wide', mine) }],
  ['budgets.override', { id: 'wide' }],
  ['budgets.resume', { id: 'wide' }],
  ['budgets.remove', { id: 'wide', confirm: true }],
  ['config.set', { key: setting, value: 'reviewer' }],
  ['config.set', { key: setting, value: 'reviewer', scope: 'installation', thread: mine }],
  ['config.set', { key: 'budgets.enabled', value: false }],
  ['config.unset', { key: setting }],
  ['config.write', { document: { plugins: { builtin: { budgets: { enabled: false } } } } }],
  ['profiles.use', { name: 'minimal' }],
]

describe('changing a thread’s agent or budget', () => {
  it.live(
    'needs the right to steer that thread',
    () =>
      boot(
        Effect.gen(function* () {
          const { read, answer, mine, theirs } = yield* scene
          for (const [id, thread] of [
            ['mine', mine],
            ['theirs', theirs],
          ] as const)
            assert.strictEqual(yield* answer(root, 'budgets.set', { budget: budget(id, thread) }), 'done')
          yield* answer(root, 'agentPresets.set', { threadId: theirs, preset: 'reviewer' })
          const before = yield* read(root, 'budgets.list')

          for (const [operation, input] of threadCalls(mine, 'mine')) {
            assert.include(yield* answer(bob, operation, input), 'has no steer grant on it', `bob ${operation}`)
            assert.include(yield* answer(erin, operation, input), 'you may', `erin ${operation}`)
            assert.notStrictEqual(yield* answer(agentOf(erin), operation, input), 'done', `erin's agent ${operation}`)
          }
          for (const who of [alice, bob, erin, guest, agentOf(alice), agentOf(guest)])
            for (const [at, [operation, input]] of threadCalls(theirs, 'theirs').entries()) {
              const hidden = yield* answer(who, operation, input)
              const [, nowhere] = threadCalls(missing, 'no-such-budget')[at] ?? assert.fail('the same calls')
              const nothing = yield* answer(who, operation, nowhere)
              assert.notStrictEqual(hidden, 'done', `${who.participant.id} ${operation}`)
              assert.strictEqual(hidden.replace(theirs, '…').replace('theirs', '…'), nothing.replace(missing, '…').replace('no-such-budget', '…'), operation)
            }
          assert.deepStrictEqual(yield* read(root, 'budgets.list'), before)

          for (const who of [alice, guest]) {
            for (const [operation, input] of threadCalls(mine, 'mine'))
              assert.strictEqual(yield* answer(who, operation, input), 'done', `${who.participant.id} ${operation}`)
            assert.strictEqual(yield* answer(alice, 'budgets.set', { budget: budget('mine', mine) }), 'done')
          }
          for (const who of [dave, root])
            for (const [operation, input] of threadCalls(theirs, `of-${who.participant.id}`))
              assert.strictEqual(yield* answer(who, operation, input), 'done', `${who.participant.id} ${operation}`)
          // The agent of someone who may steer still asks a person first.
          assert.notInclude(['done', ''], yield* answer(agentOf(alice), 'agentPresets.set', { threadId: mine, preset: 'reviewer' }))
        }),
      ),
    60_000,
  )

  it.live(
    'needs an admin when it holds beyond one thread',
    () =>
      boot(
        Effect.gen(function* () {
          const { read, answer, mine, theirs } = yield* scene
          assert.strictEqual(yield* answer(root, 'budgets.set', { budget: forAll('wide') }), 'done')
          for (const who of [alice, guest])
            for (const [operation, input] of wideCalls(mine))
              assert.include(yield* answer(who, operation, input), admins, `${who.participant.id} ${operation} ${JSON.stringify(input)}`)
          for (const who of [bob, erin, agentOf(alice)])
            for (const [operation, input] of wideCalls(mine)) assert.notStrictEqual(yield* answer(who, operation, input), 'done', operation)

          // Putting a value back is writing it.
          assert.strictEqual(yield* answer(dave, 'agentPresets.set', { preset: 'reviewer' }), 'done')
          assert.strictEqual(yield* answer(dave, 'agentPresets.set', { threadId: theirs, preset: 'reviewer' }), 'done')
          const Rows = Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String, scope: Schema.String }))
          const rows = yield* Effect.flatMap(read(dave, 'config.history'), Schema.decodeUnknownEffect(Rows))
          const [ofThread, wide] = ['thread', 'installation'].map(
            scope => rows.find(row => row.key === setting && row.scope === scope)?.id ?? assert.fail(scope),
          )
          assert.include(yield* answer(alice, 'config.revert', { id: ofThread ?? '' }), 'you may')
          assert.include(yield* answer(alice, 'config.revert', { id: wide ?? '' }), admins)
          assert.notStrictEqual(yield* answer(alice, 'config.undo', {}), 'done')
          assert.include(yield* answer(alice, 'config.undo', { scope: 'installation' }), admins)
          assert.notInclude(JSON.stringify(yield* read(alice, 'config.history')), theirs)
          assert.strictEqual(yield* answer(dave, 'config.revert', { id: ofThread ?? '' }), 'done')
          assert.strictEqual(yield* answer(dave, 'config.undo', { scope: 'installation' }), 'done')
          // Any other setting is not this rule's business.
          assert.strictEqual(yield* answer(alice, 'config.set', { key: 'inbox.enabled', value: true }), 'done')
          for (const [operation, input] of wideCalls(mine).slice(0, 8)) assert.strictEqual(yield* answer(dave, operation, input), 'done', operation)
        }),
      ),
    60_000,
  )

  it.live(
    'any other setting of one thread is steering it, and what its agent may do unasked is approving there',
    () =>
      boot(
        Effect.gen(function* () {
          const { kernel, read, answer, mine, theirs } = yield* scene
          const route = { model: 'scripted/default', account: null, effort: null }
          const steered = (thread: string): ReadonlyArray<readonly [string, Schema.Json]> => [
            ['config.set', { key: 'agent-loop.agent', value: 'worker', thread }],
            ['config.set', { key: 'agent-loop.modelRoute', value: route, thread }],
            ['config.set', { key: 'agent-loop.mode', value: 'plan', scope: 'thread', thread }],
            ['config.unset', { key: 'agent-loop.mode', thread }],
            ['config.write', { document: { plugins: { builtin: { 'agent-loop': { config: { mode: 'plan' } } } } }, scope: 'thread', thread }],
          ]
          const approved = (thread: string): ReadonlyArray<readonly [string, Schema.Json]> => [
            ['config.set', { key: 'approvals.mode', value: 'full-access', thread }],
            ['config.unset', { key: 'approvals.mode', thread }],
          ]
          const stored = (thread: string) =>
            Effect.forEach(['agent-loop.agent', 'agent-loop.modelRoute', 'agent-loop.mode', 'approvals.mode'], key => read(root, 'config.get', { key, thread }))
          const before = yield* stored(theirs)
          for (const who of [alice, bob, erin, guest, agentOf(alice), agentOf(guest)])
            for (const at of steered(theirs).keys()) {
              const [operation, input] = steered(theirs)[at] ?? assert.fail('the same calls')
              const [, nowhere] = steered(missing)[at] ?? assert.fail('the same calls')
              const hidden = yield* answer(who, operation, input)
              assert.include(hidden, 'you may change', `${who.participant.id} ${JSON.stringify(input)}`)
              assert.strictEqual(hidden.replace(theirs, '…'), (yield* answer(who, operation, nowhere)).replace(missing, '…'), operation)
            }
          for (const who of [alice, bob, erin, guest])
            for (const [operation, input] of approved(theirs)) assert.include(yield* answer(who, operation, input), 'you may change', who.participant.id)
          assert.deepStrictEqual(yield* stored(theirs), before)

          for (const [operation, input] of steered(mine)) {
            assert.include(yield* answer(bob, operation, input), 'has no steer grant on it', operation)
            for (const who of [alice, guest, agentOf(alice), dave, root, job])
              assert.strictEqual(yield* answer(who, operation, input), 'done', `${who.participant.id} ${JSON.stringify(input)}`)
          }
          // The guest steers there and does not approve.
          for (const [operation, input] of approved(mine)) {
            for (const who of [bob, guest]) assert.notStrictEqual(yield* answer(who, operation, input), 'done', `${who.participant.id} ${operation}`)
            for (const who of [alice, dave, root]) assert.strictEqual(yield* answer(who, operation, input), 'done', `${who.participant.id} ${operation}`)
          }
          yield* kernel.invoke(threadsShare, { thread: mine, with: 'guest:inv:*', rights: ['read', 'steer', 'approve'] }).pipe(withInvocation(alice))
          for (const [operation, input] of approved(mine)) assert.strictEqual(yield* answer(guest, operation, input), 'done', operation)
        }),
        // Invitations never let a guest hold `approve`; without them, this plugin's own rule decides alone.
        ['invites'],
      ),
    60_000,
  )

  it.live(
    'how everyone’s turns run, who is who and the installation’s own settings are an admin’s',
    () =>
      boot(
        Effect.gen(function* () {
          const { read, answer } = yield* scene
          const own: ReadonlyArray<readonly [string, Schema.Json]> = [
            ['config.set', { key: 'agent-loop.mode', value: 'plan' }],
            ['config.set', { key: 'agent-loop.enabled', value: false }],
            ['config.unset', { key: 'agent-loop.mode' }],
            ['config.set', { key: 'approvals.mode', value: 'full-access' }],
            ['config.set', { key: 'members.enabled', value: false }],
            ['config.set', { key: 'members.owners', value: ['alice'] }],
            ['config.set', { key: 'threads.enabled', value: false }],
            ['config.set', { key: 'participant', value: { id: 'alice', kind: 'human' } }],
            ['config.set', { key: 'trust.default', value: 'trusted' }],
            ['config.set', { key: 'server.tokens', value: [] }],
            ['config.set', { key: 'sharing', value: false }],
            ['config.write', { document: { sharing: false } }],
            ['config.write', { document: { plugins: { builtin: { members: { enabled: false } } } } }],
            ['config.write', { document: { participant: { id: 'alice', kind: 'human' } } }],
          ]
          const before = yield* read(root, 'config.location')
          for (const who of [alice, bob, erin, guest, agentOf(alice), job])
            for (const [operation, input] of own) {
              const said = yield* answer(who, operation, input)
              // Some of these only a person writes, and the settings say so before the right is asked.
              const refusal =
                operation.startsWith('config.') && who.participant.kind !== 'human'
                  ? /only an owner or admin|Only a person changes/u
                  : /only an owner or admin/u
              assert.match(said, refusal, `${who.participant.id} ${JSON.stringify(input)}`)
            }
          assert.deepStrictEqual(yield* read(root, 'config.location'), before)
          for (const who of [dave, root])
            for (const at of [0, 2, 3]) {
              const [operation, input] = own[at] ?? assert.fail('the call')
              assert.strictEqual(yield* answer(who, operation, input), 'done', `${who.participant.id} ${JSON.stringify(input)}`)
            }
        }),
      ),
    60_000,
  )

  it.live(
    'shows a thread’s agent and budgets to whoever reads the thread, and no sum over others',
    () =>
      boot(
        Effect.gen(function* () {
          const { read, answer, mine, theirs } = yield* scene
          for (const input of [budget('mine', mine), budget('theirs', theirs), everyone])
            assert.strictEqual(yield* answer(root, 'budgets.set', { budget: input }), 'done')
          for (const threadId of [mine, theirs]) assert.strictEqual(yield* answer(root, 'agentPresets.set', { threadId, preset: 'reviewer' }), 'done')
          const Ids = Schema.Array(Schema.Struct({ id: Schema.String }))
          const Listed = Schema.Array(Schema.Struct({ budget: Schema.Struct({ id: Schema.String }) }))
          const seen = (who: Invocation) =>
            Effect.map(Effect.flatMap(read(who, 'budgets.status'), Schema.decodeUnknownEffect(Ids)), rows => rows.map(row => row.id).toSorted())
          const listed = (who: Invocation) =>
            Effect.map(Effect.flatMap(read(who, 'budgets.list'), Schema.decodeUnknownEffect(Listed)), rows => rows.map(row => row.budget.id).toSorted())

          for (const who of [root, dave, agentOf(dave)]) assert.deepStrictEqual(yield* seen(who), ['everyone', 'mine', 'theirs'], who.participant.id)
          for (const who of [alice, bob, guest, agentOf(alice)]) {
            assert.deepStrictEqual(yield* seen(who), ['mine'], who.participant.id)
            assert.deepStrictEqual(yield* listed(who), ['everyone', 'mine'], who.participant.id)
            assert.include(JSON.stringify(yield* read(who, 'budgets.get', { id: 'everyone' })), '"statuses":[]')
          }
          assert.deepStrictEqual(yield* seen(erin), [])

          for (const operation of ['budgets.get', 'budgets.status'])
            assert.strictEqual(
              (yield* answer(alice, operation, { id: 'theirs' })).replace('theirs', '…'),
              (yield* answer(alice, operation, { id: 'no-such-budget' })).replace('no-such-budget', '…'),
            )
          assert.deepStrictEqual(yield* read(alice, 'budgets.status', { thread: theirs }), [])
          for (const who of [alice, bob, guest, dave, root])
            assert.include(JSON.stringify(yield* read(who, 'agentPresets.resolve', { threadId: mine })), 'reviewer', who.participant.id)
          // `config.values` follows the same reading rules as `config.get`: a thread's model route is answered to whoever may read that thread.
          assert.strictEqual(
            yield* answer(dave, 'config.set', {
              key: 'agent-loop.modelRoute',
              value: { model: 'scripted/default', account: null, effort: 'high' },
              thread: theirs,
            }),
            'done',
          )
          assert.include(JSON.stringify(yield* read(dave, 'config.values', { thread: theirs })), '"effort":"high"')
          for (const who of [alice, bob, erin, guest, agentOf(alice)]) {
            const refused = yield* answer(who, 'agentPresets.resolve', { threadId: theirs })
            assert.include(refused, 'you may read')
            assert.strictEqual(refused.replace(theirs, '…'), (yield* answer(who, 'agentPresets.resolve', { threadId: missing })).replace(missing, '…'))
            for (const [operation, input, at] of [
              ['config.resolve', { key: setting }, 'threadId'],
              ['config.get', { key: setting }, 'thread'],
              ['config.values', {}, 'thread'],
              ['config.search', { query: setting }, 'thread'],
              ['config.diff', { plugins: ['agent-presets'] }, 'thread'],
            ] as const)
              assert.deepStrictEqual(
                yield* read(who, operation, { ...input, [at]: theirs }),
                yield* read(who, operation, { ...input, [at]: missing }),
                operation,
              )
            assert.notInclude(JSON.stringify(yield* read(who, 'config.get', { key: setting, thread: theirs })), 'reviewer')
            assert.notInclude(JSON.stringify(yield* read(who, 'config.values', { thread: theirs })), '"effort":"high"')
          }
          assert.include(JSON.stringify(yield* read(bob, 'config.get', { key: setting, thread: mine })), 'reviewer')
          // A member who may read the thread is answered its model route by `config.values`, as by `config.get`.
          assert.strictEqual(
            yield* answer(alice, 'config.set', {
              key: 'agent-loop.modelRoute',
              value: { model: 'scripted/default', account: null, effort: 'low' },
              thread: mine,
            }),
            'done',
          )
          assert.include(JSON.stringify(yield* read(bob, 'config.values', { thread: mine })), '"effort":"low"')
        }),
      ),
    60_000,
  )

  it.live(
    'starts a run its budget held only for someone who may steer the thread',
    () =>
      boot(
        Effect.gen(function* () {
          const { kernel, read, answer, mine } = yield* scene
          assert.strictEqual(yield* answer(alice, 'budgets.set', { budget: budget('mine', mine, 1) }), 'done')
          yield* kernel.invoke(messagesSend, { thread: mine, parts: [{ _tag: 'Text', text: 'list the budgets' }] }).pipe(withInvocation(alice))
          const Started = Schema.Struct({ runId: Schema.String, state: Schema.String })
          const run = yield* Effect.flatMap(read(alice, 'agent.run', { threadId: mine, agent: 'worker', wait: true }), Schema.decodeUnknownEffect(Started))
          const started = yield* kernel.invoke(runsGet, { runId: run.runId }).pipe(withInvocation(alice))
          assert.strictEqual(run.state, 'failed')
          assert.include(started.reason ?? '', 'budget mine')
          const held = Effect.map(read(alice, 'budgets.status', { id: 'mine' }), rows => JSON.stringify(rows).includes(run.runId))
          const state = Effect.map(kernel.invoke(runsGet, { runId: run.runId }).pipe(withInvocation(alice)), ({ state: now }) => now)

          for (const who of [bob, erin, agentOf(erin)]) {
            assert.notStrictEqual(yield* answer(who, 'budgets.resume', { id: 'mine', wait: true }), 'done', who.participant.id)
            assert.deepStrictEqual([yield* held, yield* state], [true, 'failed'], who.participant.id)
          }
          assert.strictEqual(yield* answer(alice, 'budgets.set', { budget: budget('mine', mine, 5), resume: false }), 'done')
          const Resumed = Schema.Struct({ resumed: Schema.Array(Schema.String), failed: Schema.Array(Schema.Unknown) })
          const resumed = yield* Effect.flatMap(read(alice, 'budgets.resume', { id: 'mine', wait: true }), Schema.decodeUnknownEffect(Resumed))
          assert.deepStrictEqual(resumed, { resumed: [run.runId], failed: [] })
          assert.deepStrictEqual([yield* held, yield* state], [false, 'completed'])
        }),
      ),
    60_000,
  )

  it.live(
    'is refused over a connection by the same rules, and nobody connects without signing in',
    () =>
      boot(
        Effect.gen(function* () {
          const { theirs, mine } = yield* scene
          const { wsUrl } = Option.getOrThrow((yield* Runtime).server)
          for (const credential of ['', 'not-a-token-0123456789']) {
            const reached = yield* connect(wsUrl, { token: credential }).pipe(
              Effect.flatMap(client => client.invokeById('agentPresets.set', { threadId: theirs, preset: 'reviewer' })),
              Effect.scoped,
              Effect.timeout('5 seconds'),
              Effect.exit,
            )
            assert.strictEqual(reached._tag, 'Failure')
          }
          const client = yield* connect(wsUrl, { token })
          const refused = yield* Effect.flip(client.invokeById('agentPresets.set', { threadId: theirs, preset: 'reviewer' }))
          assert.include(JSON.stringify(refused), 'you may change')
          yield* client.invokeById('agentPresets.set', { threadId: mine, preset: 'reviewer' })
        }).pipe(Effect.scoped),
      ),
    60_000,
  )

  it.live(
    'is the owner’s as before while there is no organization',
    () =>
      boot(
        Effect.gen(function* () {
          const { kernel, read, answer } = yield* calls
          const thread = (yield* kernel.invoke(threadsCreate, { title: 'Mine' }).pipe(withInvocation(root))).id
          assert.strictEqual(yield* answer(root, 'budgets.set', { budget: forAll('wide') }), 'done')
          for (const [operation, input] of [...threadCalls(thread, 'mine'), ...wideCalls(thread).slice(0, 8)])
            assert.strictEqual(yield* answer(root, operation, input), 'done', operation)
          assert.include(JSON.stringify(yield* read(root, 'budgets.status')), 'everyone')
        }),
      ),
    60_000,
  )

  it.live(
    'a goal’s cost limit and a plan’s budget belong to their thread',
    () =>
      boot(
        Effect.gen(function* () {
          const { read, answer, mine, theirs } = yield* scene
          const goal = (threadId: string): Schema.Json => ({ threadId, objective: 'Paint the hall', maxCostMicros: 1_000, start: false })
          const plan = (threadId: string): Schema.Json => ({
            threadId,
            plan: { title: 'Paint', budgetMicros: 1_000, steps: [{ key: 'ok', condition: { _tag: 'Approval', reason: 'requested-by-user' } }] },
          })
          const Made = Schema.Struct({ id: Schema.String })
          const Rows = Schema.Array(
            Schema.Struct({ budget: Schema.Struct({ id: Schema.String, scope: Schema.String, subject: Schema.optionalKey(Schema.String) }) }),
          )
          const listed = (who: Invocation) => Effect.flatMap(read(who, 'budgets.list'), Schema.decodeUnknownEffect(Rows))
          const make = (who: Invocation, operation: string, input: Schema.Json) => Effect.flatMap(read(who, operation, input), Schema.decodeUnknownEffect(Made))

          for (const who of [bob, erin, agentOf(erin)])
            for (const [operation, input] of [
              ['goals.create', goal(mine)],
              ['plans.start', plan(mine)],
            ] as const)
              assert.notStrictEqual(yield* answer(who, operation, input), 'done', `${who.participant.id} ${operation}`)
          assert.deepStrictEqual(yield* listed(root), [])

          // Whoever may steer the thread sets both, and changes them later.
          yield* make(alice, 'goals.create', goal(mine))
          yield* make(alice, 'plans.start', plan(mine))
          yield* make(dave, 'goals.create', goal(theirs))
          yield* make(dave, 'plans.start', plan(theirs))
          const rows = yield* listed(root)
          const ofAlice = yield* listed(alice)
          assert.deepStrictEqual(rows.map(({ budget: { scope } }) => scope).toSorted(), ['run', 'run', 'trigger', 'trigger'])
          assert.deepStrictEqual(ofAlice.map(({ budget: { scope } }) => scope).toSorted(), ['run', 'trigger'])
          assert.deepStrictEqual(yield* listed(erin), [])
          const raised = ({ id, scope, subject }: (typeof rows)[number]['budget']): Schema.Json => ({
            budget: { id, scope, metric: 'costMicros', limit: 9_000, window: 'total', ...(subject === undefined ? {} : { subject }) },
          })
          const changes = (row: (typeof rows)[number]): ReadonlyArray<readonly [string, Schema.Json]> => [
            ['budgets.set', raised(row.budget)],
            ['budgets.override', { id: row.budget.id }],
            ['budgets.resume', { id: row.budget.id }],
            ['budgets.remove', { id: row.budget.id, confirm: true }],
          ]
          const own = new Set(ofAlice.map(row => row.budget.id))
          const others = rows.filter(row => !own.has(row.budget.id))
          const before = yield* read(root, 'budgets.list')

          // Not in another thread, and not by who only reads this one.
          for (const row of others)
            for (const who of [alice, guest, agentOf(alice)])
              for (const [operation, input] of changes(row))
                assert.notStrictEqual(yield* answer(who, operation, input), 'done', `${who.participant.id} ${row.budget.scope} ${operation}`)
          for (const row of ofAlice)
            for (const who of [bob, erin])
              for (const [operation, input] of changes(row))
                assert.notStrictEqual(yield* answer(who, operation, input), 'done', `${who.participant.id} ${row.budget.scope} ${operation}`)

          // Nor a wider one: not under its id, and not on a trigger or a run that is no goal's and no plan's.
          assert.strictEqual(yield* answer(root, 'budgets.set', { budget: forAll('wide') }), 'done')
          for (const { budget: held } of ofAlice) {
            assert.include(yield* answer(alice, 'budgets.set', raised({ ...held, id: 'wide' })), admins, held.scope)
            assert.include(yield* answer(alice, 'budgets.set', raised({ id: 'fresh', scope: held.scope, subject: 'nobody-knows' })), admins, held.scope)
            assert.include(yield* answer(alice, 'budgets.set', raised({ id: held.id, scope: held.scope })), admins, held.scope)
            assert.include(yield* answer(alice, 'budgets.set', { budget: forAll(held.id) }), admins, held.scope)
          }
          assert.strictEqual(yield* answer(root, 'budgets.remove', { id: 'wide', confirm: true }), 'done')
          assert.deepStrictEqual(yield* read(root, 'budgets.list'), before)

          for (const row of ofAlice)
            for (const [operation, input] of changes(row))
              assert.strictEqual(yield* answer(alice, operation, input), 'done', `${row.budget.scope} ${operation}`)
        }),
      ),
    60_000,
  )
})
