import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { accountsAdd, aiAccountsPlugin } from '@maocode/ai-accounts'
import { type AgentInfo, agentLoopPlugin, agentRun, agentsList } from '@maocode/agent-loop'
import { contribute, definePlugin, Kernel, type Plugin } from '@maocode/kernel'
import { runsGet } from '@maocode/runs'
import { builtin, builtinPlugins, local, type RuntimeServices } from '@maocode/runtime'
import { messagesList, messagesSend, threadsCreate } from '@maocode/threads/contracts'
import { workspaceRoot } from '@maocode/tools-core/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema, type Scope } from 'effect'
import { codexRuntime } from '../../../plugins/agent-runtimes/src/index.ts'
import { ModelId } from '@maocode/models/contracts'
import { Picker } from '../src/web/views/picker.ts'

/**
 * The external model choices the picker actually reads (quality-web finding 6): the shell opens its picker with
 * `agents.list { includeModels: true }`, and the Codex row that list answers with must carry the ids the CLI's own catalog
 * lists — not the runtime's default — so every row the picker draws is a pair the CLI can run.
 *
 * Two plugins answer together here, exactly as an installation loads them: `@maocode/agent-runtimes` (the Codex runtime and
 * the row `agents.list` publishes) and `@maocode/ai-accounts` (the account that owns a profile, and the catalog read behind
 * `agent.external.models`). The Codex app-server is a stand-in — it answers `model/list` per profile and records every
 * start — so a correct answer also proves which profile was read, and that a plain list starts nothing.
 *
 * A picked id then runs: the pair the picker draws is the pair the turn journals, and the argv the fake CLI echoes back
 * carries that exact `--model` under the Codex runtime, never a native provider standing in for it.
 */

const NoConfig = Schema.Struct({})

/** The native agent loop's own entry: this distribution loads it as a built-in beside the catalog, not inside it. */
const agentLoop = builtin({
  id: 'agent-loop',
  description: 'Native agent loop operations; no model is called in these proofs.',
  enabledByDefault: true,
  config: NoConfig,
  plugins: () => [agentLoopPlugin()],
})

/** A fixed workspace root: the turn runs in the directory this test made, not in a checkout. */
const fixtureWorkspace = (root: string) =>
  definePlugin({
    id: 'fixture-workspace',
    version: '1.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'fixture-root', strength: 'default', run: () => Effect.succeed({ root }) })]),
  })

/**
 * A stand-in for `codex app-server`: it answers `model/list` for the profile `CODEX_HOME` names, and appends one line to
 * `record` each time it starts, so the test reads whether a read happened instead of guessing it.
 */
const codexAppServer = (record: string) => `
const fs = process.getBuiltinModule('fs')
if (!process.argv.includes('app-server')) process.exit(0)
fs.appendFileSync(${JSON.stringify(record)}, (process.env.CODEX_HOME ?? '') + '\\n')
const name = (process.env.CODEX_HOME ?? '').split('/').filter(Boolean).at(-1) ?? ''
// One page: two offerable ids and one the CLI marks hidden, which is never offered.
const page = { data: [{ id: 'gpt-5-codex' }, { id: 'gpt-5' }, { id: 'gpt-5-internal', hidden: true }], nextCursor: null }
const answer = message => {
  if (message.method === 'initialize') return { id: message.id, result: { userAgent: 'fake-codex' } }
  if (message.method !== 'model/list' || name === '') return { id: message.id, error: { code: -32600, message: 'unavailable' } }
  return { id: message.id, result: page }
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let index = buffer.indexOf('\\n')
  while (index >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    index = buffer.indexOf('\\n')
    if (line.trim() === '') continue
    process.stdout.write(JSON.stringify(answer(JSON.parse(line))) + '\\n')
  }
})
`

interface Served {
  readonly home: string
  /** The file the Codex app-server stand-in appends its own starts to. */
  readonly record: string
}

/**
 * One process lifetime on a scratch home: the local runtime profile with its built-ins, the Codex runtime pointed at the
 * agent-runtimes fake CLI (it echoes the argv it received), the ai-accounts plugin whose Codex catalog is the app-server
 * stand-in, and a workspace root. No real provider CLI is named anywhere.
 */
const served = <A, E>(use: (installed: Served) => Effect.Effect<A, E, Kernel | FileSystem.FileSystem>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'maocode-web-external-models-' })
    const home = path.join(root, 'home')
    const workspace = path.join(root, 'workspace')
    const record = path.join(root, 'catalog-starts')
    yield* fs.makeDirectory(workspace, { recursive: true })
    const fakeCli = path.join(import.meta.dirname, '..', '..', '..', 'plugins', 'agent-runtimes', 'test', 'fixtures', 'fake-cli.mjs')
    // Every kind but Codex points at a binary that cannot run: only the catalog this test configures is ever read.
    const missing = '/nonexistent/cli'
    const catalog = { binary: process.execPath, args: ['-e', codexAppServer(record)] }
    const plugins: ReadonlyArray<Plugin<RuntimeServices>> = [
      fixtureWorkspace(workspace),
      codexRuntime({ binary: process.execPath, args: [fakeCli, '--fake-codex', '--fake-echo-argv'] }),
      aiAccountsPlugin({
        profilesRoot: path.join(home, 'profiles'),
        probeOnSelect: false,
        cli: { claude: { binary: missing }, codex: catalog, opencode: { binary: missing }, copilot: { binary: missing }, vibe: { binary: missing } },
      }),
    ]
    const runtime = local({ project: null, pluginLoad: 'off', builtins: [...builtinPlugins, agentLoop], plugins })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home, MAOCODE_HOME: home } })))
    return yield* use({ home, record }).pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
  })

const timeout = 30_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/** The profile directories the Codex catalog stand-in was started for: one line per start. */
const starts = (record: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(record))) return []
    return (yield* fs.readFileString(record)).split('\n').filter(line => line !== '')
  })

const rowOf = (agents: ReadonlyArray<AgentInfo>, id: string) => agents.find(agent => agent.id === id)

/** The text one agent answered with, as the CLI's own stream posted it. */
const answersOf = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const page = yield* kernel.invoke(messagesList, { thread: threadId, limit: 200 })
    return page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))).join('\n')
  })

describe('the external model choices a served agents list carries', () => {
  live('agents.list starts no CLI to list models; after an explicit read it answers the Codex ids the picker draws', () =>
    served(({ record }) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })

        // A plain list never starts a CLI, whatever account the installation has.
        const plain = yield* kernel.invoke(agentsList, {})
        const plainCodex = rowOf(plain, 'codex')
        assert(plainCodex !== undefined, 'the Codex runtime is on the list')
        assert.isUndefined(plainCodex.modelChoices, 'a plain list carries no catalog, because reading one starts a CLI')
        assert.deepStrictEqual(yield* starts(record), [], 'the plain list started no catalog read')

        // The picker's own list starts no CLI either (owner round 37): nothing was read yet, so it offers the CLI's default
        // and the ids AI accounts keeps for Codex, labelled configured, never as if a read had found them.
        const unread = yield* kernel.invoke(agentsList, { includeModels: true })
        const kept = rowOf(unread, 'codex')?.modelChoices ?? []
        assert.isAbove(kept.length, 0, 'the kept ids answer before any read')
        assert.deepStrictEqual([...new Set(kept.map(choice => choice.source))], ['configured'], 'no kept id is called discovered')
        assert.deepStrictEqual(yield* starts(record), [], 'opening the picker started no catalog read')
        assert.deepStrictEqual(
          Picker.rows({ agents: unread, models: [], query: '' })
            .map(row => row.key)
            .filter(key => key.includes('codex')),
          ['agent:codex', ...kept.map(choice => `choice:codex:${choice.id}`)],
          'the CLI starts on its own default model, or on a kept id a person picks',
        )

        // An explicit read (AI accounts, `readModels`) asks the CLI once; the picker then draws what it recorded.
        yield* kernel.invoke(agentsList, { includeModels: true, readModels: true })
        const listed = yield* kernel.invoke(agentsList, { includeModels: true })
        const codex = rowOf(listed, 'codex')
        assert(codex !== undefined, 'the Codex runtime is on the list')
        // The read happened, in the account that owns the profile: what the row then carries is the row's own problem.
        const read = yield* starts(record)
        assert.strictEqual(read.length, 1, 'one read, once: the opt-in catalog is not asked for again while it is current')
        assert.match(read[0] ?? '', /codex-1$/, 'the read ran in the account that owns the profile, named by its directory only')
        assert.deepStrictEqual(
          (codex.modelChoices ?? []).map(choice => [choice.id, choice.source]).sort(),
          [
            ['gpt-5', 'discovered'],
            ['gpt-5-codex', 'discovered'],
          ],
          'the CLI listed two offerable ids, and the hidden one is never offered',
        )
        assert.strictEqual(codex.modelCatalog?.state, 'discovered')

        // The picker draws one row per pair from that same list, and a pick keeps the runtime that listed the id.
        const rows = Picker.rows({ agents: listed, models: [], query: '' })
        const choices = rows.filter(row => row.key.startsWith('choice:codex:'))
        assert.deepStrictEqual(
          choices.map(row => row.key),
          ['choice:codex:gpt-5-codex', 'choice:codex:gpt-5'],
          'the ids the row answered are the ids the picker offers under that runtime, in the CLI’s own order',
        )
        const picked = choices.find(row => row.key === 'choice:codex:gpt-5-codex')
        assert(picked !== undefined)
        assert.isTrue(picked.available, 'an id an enabled account lists can be picked')
        const choice = Picker.choiceOfRow(picked, 'default')
        assert.deepStrictEqual(choice, { agentId: 'codex', model: 'codex/gpt-5-codex' }, 'the pick travels as the pair the CLI can run')
        // A served `agent.run` decodes its input: a bare CLI id fails its model Schema there, which an in-process invoke never shows.
        assert.isTrue(Schema.is(ModelId)(choice.model), 'the pick is a model id agent.run accepts')

        // The picked pair runs: the exact id reaches the CLI this runtime spawns, and no native provider stands in.
        const thread = yield* kernel.invoke(threadsCreate, { title: 'codex models' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'say hi' }] })
        const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: choice.agentId, model: choice.model, wait: true })
        assert.strictEqual(run.state, 'completed')
        const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
        assert.strictEqual(detail.kind, 'agent.external.codex', 'the turn ran as the Codex runtime, not the native loop')
        const answered = yield* answersOf(thread.id)
        assert.include(answered, '--model gpt-5-codex', 'the CLI received exactly the picked id as its own model flag')
        assert.notInclude(answered, 'scripted', 'no native model answered the turn')
        // The catalog read is still the one read: a turn names a model, it never re-reads a catalog.
        assert.strictEqual((yield* starts(record)).length, 1)
      }),
    ),
  )

  live('with no account, the Codex row still answers, its catalog is unavailable with the reason, and the default stays selectable', () =>
    served(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const listed = yield* kernel.invoke(agentsList, { includeModels: true })
        const codex = rowOf(listed, 'codex')
        assert(codex !== undefined, 'the runtime answers its row whether or not an account backs it')
        assert.deepStrictEqual(codex.modelChoices, [], 'nothing is invented for an installation with no account')
        assert.strictEqual(codex.modelCatalog?.state, 'unavailable')
        assert.match(codex.modelCatalog?.detail ?? '', /account/i, 'the row says what to do about it')
        // Selectable defaults are untouched: the native agent stays the default, and the external row is not.
        assert.deepStrictEqual(
          listed.filter(agent => agent.isDefault).map(agent => agent.id),
          ['default'],
          'a missing catalog never renames or reselects the default agent',
        )
        assert.deepStrictEqual(
          Picker.rows({ agents: listed, models: [], query: '' }).filter(row => row.key.startsWith('choice:')),
          [],
          'the picker offers no pair it could not run',
        )
      }),
    ),
  )
})
