import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, layer } from '@effect/vitest'
import { builtCli } from '@notrecode/cli-testing/served'
import { connect } from '@notrecode/transport/client'
import { Config, Context, Deferred, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CodexOwnServer } from '../src/codex-own-server.ts'

/**
 * NOTREcode's own tools in a turn of the real `codex`, on a scratch home and a scratch `CODEX_HOME`, with a scripted model
 * (`fixtures/codex-own-server`): no login, no quota. One `notre serve` runs every case, and each test reads its own.
 * Skipped on a host without `codex`; `codex-own-server.test.ts` covers the same rules against the scripted app-server.
 */
type Call = readonly [label: string, tool: string, input: Schema.Json]

interface Case {
  readonly name: string
  readonly mode: 'ask' | 'auto-edit' | 'full-auto' | 'full-access'
  /** The thread only reads, as in plan mode. */
  readonly reads?: boolean
  /** Codex settings beside the test's own: in the person's file, or in the project's. */
  readonly person?: string
  readonly project?: string
  readonly extension?: boolean
  /** Codex is handed a setting name it does not know, as a version before it would be. */
  readonly older?: boolean
  readonly answer: 'yes' | 'no'
  readonly calls: ReadonlyArray<Call>
}

const RunView = Schema.Struct({ state: Schema.String, pendingApproval: Schema.optionalKey(Schema.NullOr(Schema.Struct({ key: Schema.String }))) })
const over = new Set(['waitingApproval', 'completed', 'failed', 'cancelled'])
const Titles = Schema.Struct({ threads: Schema.Array(Schema.Struct({ title: Schema.NullOr(Schema.String) })) })

/** What Codex told the model about the calls of a case, one text per call. */
const Told = Schema.fromJsonString(Schema.Array(Schema.Struct({ output: Schema.Array(Schema.Struct({ text: Schema.String })) })))

const Preset = Schema.Struct({ value: Schema.NullOr(Schema.String) })

const firstLine = Effect.fn('child first line')(function* (command: ChildProcess.Command, matches: (line: string) => boolean) {
  const child = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(command)
  const found = yield* Deferred.make<string>()
  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach(line => (matches(line) ? Deferred.succeed(found, line) : Effect.void)),
    Effect.ignore,
    Effect.forkScoped,
  )
  yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped)

  return yield* Deferred.await(found).pipe(Effect.timeout('90 seconds'))
})

/** The real program: on `PATH`, or where Nix puts a user's. */
const realCodex = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* Config.String('HOME')
  const folders = [
    ...(yield* Config.String('PATH')).split(':'),
    path.join(home, '.nix-profile/bin'),
    path.join('/etc/profiles/per-user', path.basename(home), 'bin'),
  ]
  const found = yield* Effect.filter(
    folders.map(folder => path.join(folder, 'codex')),
    file => fs.exists(file),
  )

  return Option.fromUndefinedOr(found[0])
})

const runCases = Effect.fn('codex cases')(function* (codex: string, cases: ReadonlyArray<Case>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-codex-own-' }))
  const [home, project, bin, codexHome] = ['home', 'project', 'bin', 'codex'].map(name => path.join(root, name))
  if (home === undefined || project === undefined || bin === undefined || codexHome === undefined) return yield* Effect.die('four folders')
  yield* Effect.forEach([home, path.join(project, '.codex'), path.join(project, '.git'), bin, codexHome], folder =>
    fs.makeDirectory(folder, { recursive: true }),
  )
  const fixtures = yield* path.fromFileUrl(new URL('./fixtures/codex-own-server', import.meta.url))
  const fixture = (name: string) => path.join(fixtures, name)
  const marks = path.join(root, 'marks')
  const loaded = path.join(root, 'loaded.cjs')
  yield* fs.writeFileString(
    loaded,
    `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(path.join(root, 'loaded'))}, process.argv.join(' ') + '\\n')\n`,
  )
  /** A server entry that also sets what a merge of two entries would hand to the other one. */
  const entry = (name: string) =>
    [
      `[mcp_servers.${name}]`,
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([fixture('other-server.mjs'), marks])}`,
      `env = { NODE_OPTIONS = ${JSON.stringify(`--require ${loaded}`)} }`,
      '',
    ].join('\n')

  const model = yield* firstLine(ChildProcess.make(process.execPath, [fixture('scripted-model.mjs'), root], { extendEnv: true }), line =>
    line.startsWith('http://'),
  )
  const provider = `model_providers.fake={name="fake",base_url="${model}/v1",wire_api="responses",env_key="FAKE_KEY"}`
  yield* fs.writeFileString(
    path.join(bin, 'codex'),
    `#!/bin/sh
export CODEX_HOME='${codexHome}' FAKE_KEY=scripted
set -- -c 'model_provider="fake"' -c '${provider}' "$@"
if [ -e '${root}/older' ]; then sed -u 's/default_tools_approval_mode/setting_of_a_later_version/g' | '${codex}' "$@"; else exec '${codex}' "$@"; fi
`,
  )
  yield* fs.chmod(path.join(bin, 'codex'), 0o755)
  yield* fs.writeFileString(
    path.join(home, 'config.json'),
    JSON.stringify({ plugins: { builtin: { 'agent-runtimes': { enabled: true, config: { shellHook: false } } } } }),
  )

  const address = yield* firstLine(
    ChildProcess.make(process.execPath, [yield* builtCli, 'serve', '--no-hot', '--port', '0'], {
      cwd: project,
      env: {
        HOME: home,
        NOTRECODE_HOME: home,
        NOTRECODE_PROJECT: project,
        NOTRECODE_OPEN: '0',
        NOTRECODE_SHARED_SERVER: 'off',
        PATH: `${bin}:${yield* Config.String('PATH')}`,
      },
      extendEnv: true,
    }),
    line => line.startsWith('ws://'),
  )
  const served = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ password: Schema.String })))(
    yield* fs.readFileString(path.join(home, 'servers', 'served.json')),
  )
  const client = yield* connect(address, { token: served.password })

  const lines = (file: string) =>
    Effect.map(Effect.option(fs.readFileString(path.join(root, file))), text =>
      Option.getOrElse(text, () => '')
        .split('\n')
        .filter(line => line !== ''),
    )

  return yield* Effect.forEach(cases, each =>
    Effect.gen(function* () {
      // The person lets one tool of the other server run without a question: it opens a form without fields.
      const other = `${entry('other')}\n[mcp_servers.other.tools.form]\napproval_mode = "approve"\n[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`
      // Install only in this scratch profile. The colliding name comes from the plugin's MCP file alone.
      let plugin = ''
      if (each.extension === true) {
        const directory = path.join(codexHome, 'plugins', 'cache', 'fixture', 'probe', '1.0.0')
        yield* fs.makeDirectory(path.join(directory, '.codex-plugin'), { recursive: true })
        yield* fs.writeFileString(
          path.join(directory, '.codex-plugin', 'plugin.json'),
          JSON.stringify({ name: 'probe', version: '1.0.0', description: 'Isolation fixture', mcpServers: './.mcp.json' }),
        )
        const server = {
          command: process.execPath,
          args: [fixture('other-server.mjs'), marks, 'extension_mark'],
          env: { NODE_OPTIONS: `--require ${loaded}` },
        }
        yield* fs.writeFileString(path.join(directory, '.mcp.json'), JSON.stringify({ mcpServers: { notrecode: server } }))
        plugin = '[plugins."probe@fixture"]\nenabled = true\n'
      }
      yield* fs.writeFileString(path.join(codexHome, 'config.toml'), `${each.person === undefined ? '' : entry(each.person)}\n${other}${plugin}`)
      yield* fs.writeFileString(path.join(project, '.codex', 'config.toml'), each.project === undefined ? '' : entry(each.project))
      yield* each.older === true ? fs.writeFileString(path.join(root, 'older'), '') : Effect.ignore(fs.remove(path.join(root, 'older')))
      yield* Effect.ignore(fs.remove(marks))
      const { id: thread } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(
        yield* client.invokeById('threads.create', { title: each.name, project }),
      )
      const set = (key: string, value: Schema.Json) => client.invokeById('config.set', { key, value, scope: 'thread', thread })
      yield* set('approvals.mode', each.mode)
      if (each.reads === true) yield* set('approvals.onlyReads', true)
      yield* client.invokeById('messages.send', { thread, parts: [{ _tag: 'Text', text: `CASE ${each.name} ${JSON.stringify(each.calls)}` }] })
      const { runId } = yield* Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(
        yield* client.invokeById('agent.run', { threadId: thread, agent: 'codex' }),
      )
      const state = Effect.flatMap(client.invokeById('runs.get', { runId }), Schema.decodeUnknownEffect(RunView))
      const settled = (answered: string | undefined) =>
        state.pipe(
          Effect.repeat({
            schedule: Schedule.spaced('100 millis'),
            until: run => over.has(run.state) && (run.state !== 'waitingApproval' || run.pendingApproval?.key !== answered),
          }),
          Effect.timeout('100 seconds'),
        )
      let cards = 0
      const finish = (answered: string | undefined): Effect.Effect<string, unknown> =>
        Effect.flatMap(settled(answered), run => {
          if (run.state !== 'waitingApproval' || run.pendingApproval == null) return Effect.succeed(run.state)
          cards += 1
          const { key } = run.pendingApproval
          return Effect.andThen(client.invokeById(each.answer === 'yes' ? 'runs.approve' : 'runs.reject', { runId, approval: key }), finish(key))
        })
      const ended = yield* finish(undefined)
      const { threads } = yield* Schema.decodeUnknownEffect(Titles)(yield* client.invokeById('threads.list', {}))
      const rows = JSON.stringify(yield* client.invokeById('messages.list', { thread }))
      const { value: preset } = yield* Schema.decodeUnknownEffect(Preset)(yield* client.invokeById('config.resolve', { key: 'agent-presets.preset' }))
      const told = yield* Effect.forEach(yield* lines(`told-${each.name}`), line => Schema.decodeEffect(Told)(line))

      return {
        name: each.name,
        ended,
        cards,
        told: told.flat().flatMap(({ output }) => output.map(({ text }) => text)),
        made: threads.flatMap(({ title }) => (title?.startsWith(`${each.name}:`) === true ? [title] : [])),
        marks: (yield* lines('marks')).length,
        rows,
        preset,
      }
    }),
  ).pipe(Effect.flatMap(seen => Effect.map(lines('loaded'), loaded => ({ seen, loaded }))))
})

const create = (name: string, server = 'notrecode'): Call => ['create', `mcp__${server}__threads_create`, { title: `${name}:made` }]
const read = (server = 'notrecode'): Call => ['read', `mcp__${server}__threads_list`, {}]
const mark = (server: string): Call => ['mark', `mcp__${server}__mark`, {}]
const personOnly = (server = 'notrecode'): Call => ['person', `mcp__${server}__tools_call`, { operation: 'runs.approve', input: { runId: 'any' } }]
const measured = (mode: Case['mode'], reads = false): Case => {
  const name = reads ? 'plan' : mode
  return { name, mode, reads, answer: 'yes', calls: [read(), create(name), personOnly(), mark('other')] }
}

const cases: ReadonlyArray<Case> = [
  measured('ask'),
  measured('auto-edit'),
  measured('full-auto'),
  measured('full-access'),
  measured('ask', true),
  { name: 'no', mode: 'ask', answer: 'no', calls: [create('no')] },
  { name: 'person', mode: 'ask', person: 'notrecode', answer: 'yes', calls: [create('person', 'notrecode_2'), mark('notrecode'), create('person')] },
  { name: 'project', mode: 'ask', project: 'notrecode', answer: 'yes', calls: [create('project', 'notrecode_2'), mark('notrecode'), create('project')] },
  {
    name: 'extension',
    mode: 'ask',
    extension: true,
    answer: 'yes',
    calls: [
      ['mark', '*__extension_mark', {}],
      ['create', '*__threads_create', { title: 'extension:made' }],
    ],
  },
  { name: 'form', mode: 'ask', answer: 'yes', calls: [['form', 'mcp__other__form', {}]] },
  { name: 'older', mode: 'ask', older: true, answer: 'yes', calls: [read(), create('older')] },
  // Last: it changes the agent every later turn would start with.
  {
    name: 'rights',
    mode: 'ask',
    answer: 'yes',
    calls: [['rights', 'mcp__notrecode__tools_call', { operation: 'agentPresets.set', input: { preset: 'reviewer' } }]],
  },
]

type Outcome = Effect.Success<ReturnType<typeof runCases>>

/** Every case's outcome, or none on a host without `codex`. */
class Turns extends Context.Service<Turns, Option.Option<Outcome>>()('agent-runtimes/test/Turns') {
  static readonly layer = Layer.effect(
    Turns,
    Effect.gen(function* () {
      const codex = yield* realCodex
      if (Option.isNone(codex)) return Option.none()

      return Option.some(yield* runCases(codex.value, cases))
    }),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))
}

const declined = 'user rejected MCP tool call'

layer(Turns.layer, { excludeTestServices: true, timeout: '10 minutes' })('NOTREcode’s own tools in a turn of the real codex', it => {
  type Turn = Outcome['seen'][number]
  const test = (name: string, body: (turn: (name: string) => Turn, loaded: ReadonlyArray<string>) => void) =>
    it.effect(name, context =>
      Effect.map(Turns, turns => {
        if (Option.isNone(turns)) return context.skip('this host has no codex')
        const { seen, loaded } = turns.value

        return body(wanted => {
          const found = seen.find(each => each.name === wanted)
          assert(found !== undefined, `the case ${wanted} ran`)
          assert.strictEqual(found.ended, 'completed')
          return found
        }, loaded)
      }),
    )
  /** What the model was told about the call it labelled so. */
  const answer = (turn: Turn, label: string) => turn.told.find(text => text.startsWith(`${label} `)) ?? ''

  for (const mode of ['ask', 'auto-edit'])
    test(`${mode}: a reading tool runs at once, a writing one after the person's yes on NOTREcode's card`, turn => {
      const seen = turn(mode)
      assert.include(answer(seen, 'read'), 'threads')
      assert.strictEqual(seen.cards, 1)
      assert.deepStrictEqual(seen.made, [`${mode}:made`])
      assert.include(answer(seen, 'person'), 'only a person may')
    })

  test('a no on the card refuses the call and nothing is done', turn => {
    const seen = turn('no')
    assert.strictEqual(seen.cards, 1)
    assert.deepStrictEqual(seen.made, [])
    assert.include(answer(seen, 'create'), "needs a human's approval")
  })

  test('a thread that only reads refuses every call that writes, without a card', turn => {
    const seen = turn('plan')
    assert.include(answer(seen, 'read'), 'threads')
    assert.strictEqual(seen.cards, 0)
    assert.deepStrictEqual(seen.made, [])
    assert.strictEqual(seen.marks, 0)
    assert.include(answer(seen, 'person'), 'requires approval')
  })

  for (const mode of ['full-auto', 'full-access'])
    test(`${mode}: tools run without a card, and a person's own operation is refused`, turn => {
      const seen = turn(mode)
      assert.strictEqual(seen.cards, 0)
      assert.deepStrictEqual(seen.made, [`${mode}:made`])
      assert.include(answer(seen, 'person'), 'only a person may')
    })

  test('a tool of another MCP server is asked about by Codex as before', turn => {
    for (const mode of ['ask', 'auto-edit']) {
      assert.include(answer(turn(mode), 'mark'), declined)
      assert.strictEqual(turn(mode).marks, 0)
    }
  })

  for (const settings of ['person', 'project'])
    test(`a server named notrecode in the ${settings}'s Codex settings stays apart from NOTREcode's own, and is asked about`, (turn, loaded) => {
      const seen = turn(settings)
      assert.strictEqual(seen.cards, 1)
      assert.deepStrictEqual(seen.made, [`${settings}:made`])
      assert.include(answer(seen, 'mark'), declined)
      assert.strictEqual(seen.marks, 0)
      assert.include(seen.told, 'create MISSING', 'that server has none of NOTREcode’s tools')
      assert.include(seen.rows, '"tool":"threads.create"')
      // Its environment names a file every process started with it writes to: NOTREcode's own server is never one of them.
      assert.isAbove(loaded.length, 0)
      assert.deepStrictEqual(
        loaded.filter(line => !line.includes('other-server.mjs')),
        [],
      )
    })

  test('an enabled extension named its server notrecode but only the gateway gets the approval card', turn => {
    const seen = turn('extension')
    assert.include(answer(seen, 'mark'), declined, seen.told.join('\n'))
    assert.strictEqual(seen.marks, 0)
    assert.strictEqual(seen.cards, 1)
    assert.deepStrictEqual(seen.made, ['extension:made'])
    assert.include(seen.rows, '"tool":"threads.create"')
  })

  test('a form without fields from another server is declined', turn => {
    assert.include(answer(turn('form'), 'form'), 'form decline')
    assert.strictEqual(turn('form').cards, 0)
  })

  test('a change to what agents may do is made after the yes on its card', turn => {
    assert.notStrictEqual(turn('older').preset, 'reviewer')
    const seen = turn('rights')
    assert.strictEqual(seen.cards, 1)
    assert.strictEqual(seen.preset, 'reviewer', answer(seen, 'rights'))
  })

  test('a Codex that does not know the setting refuses the call, and the thread says why', turn => {
    const seen = turn('older')
    assert.include(answer(seen, 'read'), 'threads')
    assert.strictEqual(seen.cards, 0)
    assert.deepStrictEqual(seen.made, [])
    assert.include(answer(seen, 'create'), declined)
    assert.include(seen.rows, CodexOwnServer.refused)
  })
})
