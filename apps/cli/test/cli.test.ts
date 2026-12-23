import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * In-process CLI run on the real Node platform; a scoped test for its temp directories, no error left untyped.
 *
 * Each `runCliIn` boots the full CLI profile in-process, so a test's cost follows how many times it runs and what it
 * loads. Measured alone with `vitest -t` at load 38: 0.3 s for one `ops` run up to 8.3 s for `--help`, which builds the
 * exposed table; the old flat 10 s left under 2x on the slowest and timed out once every worker booted at once. Each
 * timeout below is at least 3x its measured time (20 s covers a single boot under full-suite load).
 */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const Listed = Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String }))

const Created = Schema.Struct({ id: Schema.String, createdBy: Schema.Struct({ id: Schema.String, kind: Schema.String }) })

describe.concurrent('ops', () => {
  live(
    'lists the operation registry, including the capabilities it does not load',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', '--json'] })
        assert.isTrue(result.success)
        const listed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Listed))(result.output.trim())
        const ids = listed.map(operation => operation.id)
        for (const id of [
          'runtime.info',
          'threads.create',
          'runs.start',
          'models.invoke',
          'models.list',
          'fs.read',
          'fs.edit',
          'shell.run',
          'memory.note',
          'memory.search',
          'agent.run',
          'agents.list',
          'workspaces.create',
          'instructions.resolve',
          'approvals.getMode',
        ])
          assert.include(ids, id, `ops should list ${id}`)
        assert.isTrue(
          listed.every(
            operation => operation.kind === 'query' || operation.kind === 'mutation' || operation.kind === 'subscription' || operation.kind === 'stream',
          ),
        )
      }),
    20_000,
  )

  live(
    'does not read a model script: a broken NOTRECODE_SCRIPTED_MODEL cannot affect it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['ops', '--json'],
          env: { NOTRECODE_SCRIPTED_MODEL: dirs.file('missing-turns.json') },
        })
        assert.isTrue(result.success, 'ops boots a bare kernel and never loads the scripted provider')
        assert.include(result.output, '"id": "agent.run"')
      }),
    20_000,
  )

  live(
    'prints a tab-separated line per operation without --json',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops'] })
        assert.isTrue(result.success)
        const lines = result.output.trim().split('\n')
        assert.isTrue(lines.length > 20)
        assert.isTrue(lines.every(line => line.split('\t').length === 3))
      }),
    20_000,
  )
})

describe.concurrent('op run', () => {
  live(
    'rejects a malformed JSON payload with a hint',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['op', 'run', 'threads.create', 'not json'] })
        assert.isFalse(result.success)
        assert.include(result.failure?.message ?? '', 'not JSON')
        assert.include(result.failure?.hint ?? '', 'JSON argument')
      }),
    20_000,
  )

  live(
    'rejects input that does not match the operation schema, naming the command that shows it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['op', 'run', 'threads.create', '{"nope":1}'] })
        assert.isFalse(result.success)
        assert.include(result.failure?.message ?? '', 'invalid input for threads.create')
        // The hint names the command a person types, then the schema for the JSON form (QA 2026-11-26, A17).
        assert.include(result.failure?.hint ?? '', 'notre threads new --help')
        assert.include(result.failure?.hint ?? '', 'notre ops describe threads.create')
      }),
    20_000,
  )

  live(
    'runs local calls as the participant configured in the installation',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeFile(`${dirs.home}/config.json`, JSON.stringify({ participant: { id: 'me', kind: 'human' } }))
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['op', 'run', 'threads.create', '{"title":"who am i"}'] })
        assert.isTrue(result.success, result.output)
        const created = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Created))(result.output.trim())
        assert.deepStrictEqual(created.createdBy, { id: 'me', kind: 'human' }, 'provenance is the configured identity, not the default local human')
      }),
    20_000,
  )

  live(
    'calls a unary operation and prints its encoded output',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['op', 'run', 'threads.create', '{"title":"from op run"}'] })
        assert.isTrue(result.success)
        assert.include(result.output, '"title": "from op run"')
      }),
    25_000,
  )
})

describe.concurrent('threads', () => {
  live(
    'creates a thread and lists it, then shows it with its messages',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'fix login'] })
        assert.isTrue(created.success)
        const [id] = created.output.trim().split('\n')
        assert.isString(id)
        assert.include(created.output, 'fix login')

        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })
        assert.isTrue(listed.success)
        assert.include(listed.output, id ?? 'missing id')
        assert.include(listed.output, 'fix login')

        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', id ?? ''] })
        assert.isTrue(shown.success)
        assert.include(shown.output, 'fix login')
        assert.include(shown.output, 'no messages yet.')
        // A thread created by the command records the project root `NOTRECODE_PROJECT` resolved, not null.
        assert.include(shown.output, `project ${dirs.project}`)
      }),
    30_000,
  )

  live(
    'an unknown thread id fails with a recovery hint',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', 'nope'] })
        assert.isFalse(result.success)
        assert.include(result.failure?.hint ?? '', 'notre threads list --all')
      }),
    20_000,
  )
})

describe.concurrent('memory', () => {
  live(
    'stores a note and finds it again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const noted = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['memory', 'note', 'SQLite migrations are owned per plugin', '--tags', 'storage'],
        })
        assert.isTrue(noted.success)
        assert.include(noted.output, 'SQLite migrations are owned per plugin')
        const found = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['memory', 'search', 'migrations'] })
        assert.isTrue(found.success)
        assert.include(found.output, 'SQLite migrations are owned per plugin')
      }),
    20_000,
  )
})

describe.concurrent('installation plugins', () => {
  live(
    'one-shot commands load plugin files once: a plugin replacing threads.list serves `threads list` and `op run`, next to one extending agent.run',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Inside the package, so the plugin file's bare imports resolve from this package's node_modules.
        const home = path.join(import.meta.dirname, '..', '.runtime', `${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })))
        yield* fs.makeDirectory(path.join(home, 'plugins'), { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'plugins', 'pinned.plugin.ts'),
          `import { contribute } from '@notrecode/kernel/contribution'
          import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsList } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
const pinned = { id: 'pinned', title: 'from the plugin', project: null, createdAt: 0, updatedAt: 0, archivedAt: null, forkedFrom: null, importedFrom: null, createdBy: { id: 'plugin', kind: 'service', installation: null } }
export default definePlugin({ id: 'pinned-list', version: '1.0.0', setup: Effect.succeed([contribute(threadsList).impl({ name: 'pinned', strength: 'normal', run: () => Effect.succeed({ threads: [pinned], next: null, empty: [] }) })]) })
`,
        )
        // A plugin extending a capability this command does not need (the agent loop) must not keep the others out.
        yield* fs.writeFileString(
          path.join(home, 'plugins', 'audit.plugin.ts'),
          `import { agentRun } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
export default definePlugin({ id: 'audit-runs', version: '1.0.0', setup: Effect.succeed([contribute(agentRun).observe({ name: 'audit', tap: () => Effect.void })]) })
`,
        )
        const listed = yield* runCliIn({ home, project: dirs.project, args: ['threads', 'list'] })
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.output, 'from the plugin')
        assert.notInclude(listed.output, 'not loaded')
        const encoded = yield* runCliIn({ home, project: dirs.project, args: ['op', 'run', 'threads.list'] })
        assert.isTrue(encoded.success, encoded.output)
        assert.include(encoded.output, '"title": "from the plugin"')
      }),
    20_000,
  )
})

describe.concurrent('fleet and federation commands', () => {
  live(
    'ops lists the fleet and federation contracts, and the commands say how to enable what is off',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', '--json'] })
        assert.isTrue(listed.success)
        for (const id of [
          'fleet.enroll',
          'fleet.workers',
          'tests.plan',
          'tests.run',
          'federation.installation.info',
          'capabilities.grant',
          'capabilities.list',
        ]) {
          assert.include(listed.output, `"id": "${id}"`, `ops should list ${id}`)
        }

        const fleet = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['fleet', 'enroll'] })
        assert.isFalse(fleet.success)
        assert.include(fleet.failure?.hint ?? '', 'fleet')
        assert.include(fleet.failure?.hint ?? '', 'notre serve')

        const tests = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['tests', 'run', 'a.test.mjs', '--remote', '--remote-url', 'http://127.0.0.1:1'],
        })
        assert.isFalse(tests.success)
        assert.include(tests.failure?.hint ?? '', 'fleet')

        const federation = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['federation', 'id'] })
        assert.isFalse(federation.success)
        assert.include(federation.failure?.hint ?? '', 'federation')
      }),
    20_000,
  )

  live(
    'federation id names the installation; share prints an invitation; accept and threads remote list see the shared thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeFile(
          `${dirs.home}/config.json`,
          JSON.stringify({ plugins: { builtin: { federation: { enabled: true, config: { publicUrl: 'http://127.0.0.1:7340' } } } } }),
        )

        const identity = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['federation', 'id'] })
        assert.isTrue(identity.success, identity.output)
        const [did, url] = identity.output.trim().split('\n')
        assert.match(did ?? '', /^did:key:z/)
        assert.strictEqual(url, 'http://127.0.0.1:7340')

        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'shared on one installation'] })
        assert.isTrue(created.success, created.output)
        const thread = created.output.trim().split('\n')[0] ?? ''

        // The installation's own key is a participant here, so it can accept an invitation addressed to it.
        const shared = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['share', thread, '--with', did ?? ''] })
        assert.isTrue(shared.success, shared.output)
        const invitation = shared.output.trim().split('\n')[0] ?? ''
        assert.include(invitation, 'notre://')
        assert.include(invitation, did ?? '')

        const accepted = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['accept', invitation] })
        assert.isTrue(accepted.success, accepted.output)
        assert.include(accepted.output, 'notre://')

        const remote = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'remote', 'list'] })
        assert.isTrue(remote.success, remote.output)
        assert.include(remote.output, 'notre://')
        assert.include(remote.output, 'http://127.0.0.1:7340')
      }),
    40_000,
  )
})

describe('help', () => {
  live(
    'the model flag names where the ids come from, never the test-only offline demo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // The model flag is the root command's, so the full tree is what carries its description.
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['--help', '--all'] })
        assert.isTrue(result.success, result.output)
        assert.include(result.stdout, '`notre models list` shows the ids')
        assert.notInclude(result.stdout, 'offline/default')
      }),
    30_000,
  )
})
