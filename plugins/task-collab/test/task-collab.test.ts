import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { backlogCreate, backlogDone, backlogGet, backlogList, backlogMove, backlogPlugin, backlogUpdate } from '@notrecode/backlog'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { human } from '@notrecode/kernel-test/invocation'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Path, Ref, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { tasksClaim, tasksContribute, tasksGet, tasksList, tasksPublish, tasksReceipts, tasksVerify } from '../src/contracts.ts'
import { taskCollabPlugin } from '../src/index.ts'

const NoConfig = Schema.Struct({})

const withSetupServices = <Rest, A>(plugin: Plugin<Rest | A>, services: Layer.Layer<A>): Plugin<Exclude<Rest, A>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

const lastUser = (request: ModelRequest) => {
  const message = request.messages.findLast(entry => entry.role === 'user')
  return message?.role === 'user' && typeof message.content === 'string' ? message.content : ''
}

/** The reviewer passes the work only once a contribution says tests were added. */
const reviewer = (request: ModelRequest): ScriptedTurn =>
  lastUser(request).includes('tests added') ? { text: ['All parts are there. VERDICT: PASS'] } : { text: ['The tests are missing. VERDICT: FAIL'] }

const session = <A, E>(
  use: (dirs: { readonly workspace: string }) => Effect.Effect<A, E, Kernel | Scope.Scope | FileSystem.FileSystem | Path.Path | SqlClient.SqlClient>,
  extraPlugins: ReadonlyArray<Plugin<RuntimeServices>> = [],
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-task-collab-' })
    const workspace = path.join(root, 'workspace')
    yield* fs.makeDirectory(workspace, { recursive: true })
    const tools = withSetupServices(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(workspace), ShellJobs.layer))
    const entry = (id: string, plugins: () => ReadonlyArray<Plugin<RuntimeServices>>) =>
      builtin({ id, description: id, enabledByDefault: true, config: NoConfig, plugins: () => plugins() })
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: distribution => [
        ...distribution.filter(each => !['backlog', 'task-collab'].includes(each.id)),
        entry('models', () => [modelsPlugin(), scriptedModels({ turns: [reviewer], repeat: true })]),
        entry('tools', () => [tools]),
        entry('agent-loop', () => [
          agentLoopPlugin({
            defaultModel: 'scripted/default',
            agents: [{ id: 'reviewer', model: 'scripted/default', systemPrompt: 'REVIEWER: answer with a verdict.', tools: [] }],
          }),
        ]),
        entry('backlog', () => [backlogPlugin({})]),
      ],
      plugins: [taskCollabPlugin(), ...extraPlugins],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: path.join(root, 'home') } })))
    return yield* use({ workspace }).pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provideService(CurrentInvocation, alice))

const alice = human('alice', { correlationId: 'test' })
const agent = (id: string): Participant => ({ id: `agent:${id}`, kind: 'agent' })
const as = (participant: Participant) => withInvocation({ participant, scope: {}, correlationId: `test-${participant.id}` })

describe('task collaboration', () => {
  it.live(
    'two agents claim one task and contribute; a failing verification keeps it open, a passing one completes it with signed receipts',
    () =>
      session(dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const flag = path.join(dirs.workspace, 'verified.flag')
          const item = yield* kernel.invoke(backlogCreate, { title: 'Ship the parser', body: 'Parser and its tests.' })
          const task = yield* kernel.invoke(tasksPublish, {
            item: `b:${item.id}`,
            pool: ['alpha', 'beta'],
            maxContributors: 2,
            verification: { _tag: 'Command', command: `test -e '${flag}'` },
          })
          assert.deepInclude(task, { id: item.id, state: 'open', activeContributors: 0, lastVerification: null })
          assert.strictEqual((yield* kernel.invoke(backlogGet, { id: item.id })).item.claim?.holder.id, `task:${item.id}`, 'the task holds the item')

          yield* kernel.invoke(tasksClaim, { task: item.id }).pipe(as(agent('alpha')))
          yield* kernel.invoke(tasksClaim, { task: item.id }).pipe(as(agent('beta')))
          const outsider = yield* Effect.flip(kernel.invoke(tasksClaim, { task: item.id }).pipe(as(agent('gamma'))))
          assert.deepInclude(outsider, { _tag: 'TaskRefused', reason: 'notInPool' })
          const third = yield* Effect.flip(kernel.invoke(tasksClaim, { task: item.id }))
          assert.deepInclude(third, { _tag: 'TaskRefused', reason: 'full' }, 'two active contributors is the maximum')
          const unclaimed = yield* Effect.flip(kernel.invoke(tasksContribute, { task: item.id, summary: 'drive-by' }).pipe(as(agent('gamma'))))
          assert.deepInclude(unclaimed, { _tag: 'TaskRefused', reason: 'notClaimed' })

          const parser = yield* kernel.invoke(tasksContribute, { task: item.id, summary: 'parser written', ref: 'src/parser.ts' }).pipe(as(agent('alpha')))
          const tests = yield* kernel.invoke(tasksContribute, { task: item.id, summary: 'tests added', ref: 'test/parser.test.ts' }).pipe(as(agent('beta')))
          assert.isTrue(parser.receipt.verified && tests.receipt.verified, 'each contribution has a receipt signed by this installation')
          assert.match(parser.receipt.signer, /^did:key:z/u)

          const failed = yield* kernel.invoke(tasksVerify, { task: item.id })
          assert.deepInclude(failed, { attempt: 1, passed: false })
          assert.match(failed.output, /^exit 1/u)
          assert.deepInclude((yield* kernel.invoke(tasksGet, { task: item.id })).task, { state: 'open', lastVerification: 'failed', contributions: 2 })

          yield* fs.writeFileString(flag, 'ok\n')
          const passed = yield* kernel.invoke(tasksVerify, { task: item.id })
          assert.deepInclude(passed, { attempt: 2, passed: true })
          const detail = yield* kernel.invoke(tasksGet, { task: item.id })
          assert.deepInclude(detail.task, { state: 'completed', lastVerification: 'passed' })
          assert.deepStrictEqual(
            detail.contributions.map(row => [row.participant.id, row.summary, row.receipt.verified]),
            [
              ['agent:alpha', 'parser written', true],
              ['agent:beta', 'tests added', true],
            ],
          )
          const board = yield* kernel.invoke(backlogGet, { id: item.id })
          assert.strictEqual(board.item.status, 'review', 'a verified task goes to review; a person accepts it as done')
          assert.isNull(board.item.claim, 'and the task gave its claim back')
          assert.deepStrictEqual(
            board.comments.map(comment => comment.body.split('\n')[0]),
            ['Task verification 1 failed:', 'Task verification 2 passed:'],
          )
          const late = yield* Effect.flip(kernel.invoke(tasksContribute, { task: item.id, summary: 'late' }).pipe(as(agent('alpha'))))
          assert.deepInclude(late, { reason: 'notOpen' })

          const receipts = yield* kernel.invoke(tasksReceipts, { task: item.id })
          assert.deepStrictEqual(
            receipts.map(row => [row.kind, row.verified]),
            [
              ['contribution', true],
              ['contribution', true],
              ['verification', true],
              ['verification', true],
            ],
          )
          // An edited receipt no longer verifies.
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE collab_receipts SET text = 'parser written and shipped' WHERE id = ${parser.receipt.id}`
          const tampered = yield* kernel.invoke(tasksReceipts, { task: item.id })
          assert.isFalse(tampered.find(row => row.id === parser.receipt.id)?.verified)
        }),
      ),
    // Boots the local runtime (SQLite, every built-in) and spawns the verification command twice.
    15_000,
  )

  it.live(
    'doneWhen: verified (people only) lets a passing verification mark the item done; the default leaves it in review',
    () =>
      session(() =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Bump the lockfile' })
          const byAgent = yield* Effect.flip(
            kernel.invoke(tasksPublish, { item: item.id, doneWhen: 'verified', verification: { _tag: 'Command', command: 'true' } }).pipe(as(agent('alpha'))),
          )
          assert.deepInclude(byAgent, { _tag: 'TaskRefused', reason: 'notAPerson' })
          const task = yield* kernel.invoke(tasksPublish, { item: item.id, doneWhen: 'verified', verification: { _tag: 'Command', command: 'true' } })
          assert.strictEqual(task.doneWhen, 'verified')
          yield* kernel.invoke(tasksClaim, { task: item.id }).pipe(as(agent('alpha')))
          yield* kernel.invoke(tasksContribute, { task: item.id, summary: 'lockfile bumped' }).pipe(as(agent('alpha')))
          // The verification is triggered by the agent; the move to done is the publisher's opt-in.
          assert.deepInclude(yield* kernel.invoke(tasksVerify, { task: item.id }).pipe(as(agent('alpha'))), { passed: true })
          const board = yield* kernel.invoke(backlogGet, { id: item.id })
          assert.strictEqual(board.item.status, 'done')
          assert.isNull(board.item.claim)
          assert.deepInclude(
            board.activity.find(entry => entry.kind === 'moved'),
            {
              actor: { id: 'agent:alpha', kind: 'agent' },
              onBehalfOf: { id: 'alice', kind: 'human' },
              reason: `verified task b:${item.id}`,
            },
            'the move names the agent that ran the verification, on behalf of the person who opted in, and why',
          )
          const done = (yield* kernel.invoke(backlogList, {})).columns.find(column => column.category === 'done')
          const withoutPerson = yield* Effect.flip(kernel.invoke(backlogMove, { id: item.id, status: done?.id ?? 'done' }).pipe(as(agent('gamma'))))
          assert.deepInclude(withoutPerson, { _tag: 'TransitionRefused' }, 'an agent still cannot mark an item done without a person behind it')
          const attributedToAgent = yield* Effect.flip(
            kernel
              .invoke(backlogDone, {
                id: item.id,
                status: done?.id ?? 'done',
                onBehalfOf: { id: 'agent:alpha', kind: 'agent' },
                reason: `verified task b:${item.id}`,
              })
              .pipe(as(agent('alpha'))),
          )
          assert.deepInclude(
            attributedToAgent,
            { _tag: 'TransitionRefused' },
            'the attributed seam refuses too: the done rule still needs a person behind the move',
          )
        }),
      ),
    // Boots the local runtime and spawns the verification command once.
    15_000,
  )

  it.live(
    'a reviewer agent verifies: FAIL until a contribution adds the tests, then PASS',
    () =>
      session(() =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Ship the lexer' })
          yield* kernel.invoke(tasksPublish, { item: item.id, verification: { _tag: 'Reviewer', agent: 'reviewer' } })
          yield* kernel.invoke(tasksClaim, { task: item.id }).pipe(as(agent('alpha')))
          yield* kernel.invoke(tasksContribute, { task: item.id, summary: 'lexer written' }).pipe(as(agent('alpha')))
          const first = yield* kernel.invoke(tasksVerify, { task: item.id })
          assert.deepInclude(first, { passed: false, output: 'The tests are missing. VERDICT: FAIL' })
          assert.isNotNull(first.thread)
          yield* kernel.invoke(tasksContribute, { task: item.id, summary: 'tests added' }).pipe(as(agent('alpha')))
          const second = yield* kernel.invoke(tasksVerify, { task: item.id })
          assert.deepInclude(second, { passed: true, attempt: 2 })
          assert.deepStrictEqual(
            (yield* kernel.invoke(tasksList, {})).map(task => [task.id, task.state]),
            [[item.id, 'completed']],
          )
          const panels = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ _tag: Schema.String, id: Schema.String })))(
            yield* kernel.invokeEncoded('ui.contributions', {}),
          )
          assert.deepInclude(panels, { _tag: 'PanelKind', id: 'task-collab.tasks' }, 'the web panel is a layout contribution')
        }),
      ),
    // Boots the local runtime and runs two scripted reviewer turns.
    15_000,
  )

  it.live(
    'a task whose item waits on an open blocker cannot be claimed; the claim works once the blocker is done',
    () =>
      session(() =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const blocker = yield* kernel.invoke(backlogCreate, { title: 'Land the parser' })
          const blocked = yield* kernel.invoke(backlogCreate, { title: 'Ship the CLI on it' })
          yield* kernel.invoke(backlogUpdate, { id: blocked.id, addLinks: [{ type: 'item', target: blocker.id, relation: 'depends-on' }] })
          yield* kernel.invoke(tasksPublish, { item: blocked.id, verification: { _tag: 'Command', command: 'true' } })

          const refused = yield* Effect.flip(kernel.invoke(tasksClaim, { task: blocked.id }).pipe(as(agent('alpha'))))
          assert.deepInclude(refused, { _tag: 'TaskRefused', reason: 'blocked' })
          assert.include(refused.message, `b:${blocker.id}`, 'the refusal names the open item it waits on')
          assert.deepInclude(yield* kernel.invoke(tasksGet, { task: blocked.id }), { contributors: [] }, 'nothing was claimed')

          yield* kernel.invoke(backlogMove, { id: blocker.id, status: 'done' })
          const claimed = yield* kernel.invoke(tasksClaim, { task: blocked.id }).pipe(as(agent('alpha')))
          assert.deepInclude(claimed, { task: blocked.id }, 'the same claim succeeds once its blocker is done')
        }),
      ),
    // Boots the local runtime (SQLite, every built-in).
    15_000,
  )

  it.live(
    'creates the installation key when the first receipt is signed, not at setup',
    () =>
      session(() =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const kernel = yield* Kernel
          // The key, not its table: a home that starts from the shared migrated copy may already have the empty table.
          const installationKeys = Effect.gen(function* () {
            const tables = yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'identities'`

            return tables.length === 0 ? [] : yield* sql<{ readonly did: string }>`SELECT did FROM identities`
          })
          assert.deepStrictEqual(yield* installationKeys, [], 'setup creates no key')

          const item = yield* kernel.invoke(backlogCreate, { title: 'Ship the parser' })
          yield* kernel.invoke(tasksPublish, { item: `b:${item.id}`, verification: { _tag: 'Command', command: 'true' } })
          yield* kernel.invoke(tasksClaim, { task: item.id }).pipe(as(agent('alpha')))
          assert.deepStrictEqual(yield* installationKeys, [], 'publishing and claiming sign nothing')

          const contributed = yield* kernel.invoke(tasksContribute, { task: item.id, summary: 'parser written' }).pipe(as(agent('alpha')))
          assert.isTrue(contributed.receipt.verified, 'the first receipt is signed with the key created for it')
          assert.lengthOf(yield* installationKeys, 1, 'one installation key')
        }),
      ),
    // Boots the local runtime (SQLite, every built-in) and signs one receipt.
    15_000,
  )

  it.live(
    'two signing calls that start together create one installation key',
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        const arrivals = yield* Ref.make(0)
        // Both contributions reach `tasksContribute` before either loads the key: the second one releases the gate.
        const holdUntilBothStarted = definePlugin<RuntimeServices>({
          id: 'fixture-signing-gate',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(tasksContribute).around({
              name: 'hold-until-both-started',
              wrap: next => input =>
                Effect.gen(function* () {
                  const arrived = yield* Ref.updateAndGet(arrivals, count => count + 1)
                  if (arrived === 2) yield* Deferred.succeed(gate, void 0)
                  yield* Deferred.await(gate)
                  return yield* next(input)
                }),
            }),
          ]),
        })
        return yield* session(
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const sql = yield* SqlClient.SqlClient
              const item = yield* kernel.invoke(backlogCreate, { title: 'Ship both parts' })
              yield* kernel.invoke(tasksPublish, {
                item: `b:${item.id}`,
                pool: ['alpha', 'beta'],
                maxContributors: 2,
                verification: { _tag: 'Command', command: 'true' },
              })
              yield* kernel.invoke(tasksClaim, { task: item.id }).pipe(as(agent('alpha')))
              yield* kernel.invoke(tasksClaim, { task: item.id }).pipe(as(agent('beta')))
              const [alpha, beta] = yield* Effect.all(
                [
                  kernel.invoke(tasksContribute, { task: item.id, summary: 'parser written' }).pipe(as(agent('alpha'))),
                  kernel.invoke(tasksContribute, { task: item.id, summary: 'tests added' }).pipe(as(agent('beta'))),
                ],
                { concurrency: 'unbounded' },
              )
              assert.isTrue(alpha.receipt.verified && beta.receipt.verified, 'both receipts verify')
              assert.strictEqual(alpha.receipt.signer, beta.receipt.signer, 'one key signed both')
              assert.deepStrictEqual(
                yield* sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM identities`,
                [{ count: 1 }],
                'the concurrent first signs created one key, not two',
              )
            }),
          [holdUntilBothStarted],
        )
      }),
    // Boots the local runtime (SQLite, every built-in) and signs two receipts.
    15_000,
  )
})
