import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { checkout } from '@notrecode/cli-testing/checkout'
import { scratch, type Scratch, withScript } from '@notrecode/cli-testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * A project plugin file that runs a real external runtime on a fake CLI: `plugins/agent-runtimes` owns the adapter, and
 * this only points it at the fixture, so the turn crosses the same process boundary as `claude -p` does.
 */
const externalRuntime = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const runtimes = (yield* checkout).plugin('agent-runtimes')
    // Inside @notrecode/agent-runtimes, so the plugin file's relative import and that package's dependencies resolve.
    const plugins = path.join(runtimes, '.runtime', `headless-${WallClock.randomId()}`)
    yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(plugins, { recursive: true })))
    yield* fs.makeDirectory(plugins, { recursive: true })
    const fakeCli = path.join(runtimes, 'test', 'fixtures', 'fake-cli.mjs')
    yield* fs.writeFileString(
      path.join(plugins, 'external.plugin.ts'),
      `import { claudeCodeRuntime } from '../../src/index.ts'
export default claudeCodeRuntime({ binary: process.execPath, args: [${JSON.stringify(fakeCli)}] })
`,
    )
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { directories: [plugins] } }))
  })

/**
 * The same fixture for Codex, with `agent-loop.defaultAgent: codex`: a caller that names no agent runs the runtime agent
 * the setting selects, so `-p` goes through the CLI instead of the native loop's offline fallback. The binary is the
 * app-server stand-in: a local text turn in a mode that asks (`-p --yes` keeps `ask`) runs on `codex app-server`.
 */
const codexDefaultRuntime = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const runtimes = (yield* checkout).plugin('agent-runtimes')
    const plugins = path.join(runtimes, '.runtime', `codex-${WallClock.randomId()}`)
    yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(plugins, { recursive: true })))
    yield* fs.makeDirectory(plugins, { recursive: true })
    const fakeAppServer = path.join(runtimes, 'test', 'fixtures', 'codex-app-server', 'fake-app-server.mjs')
    yield* fs.writeFileString(
      path.join(plugins, 'codex.plugin.ts'),
      `import { codexRuntime } from '../../src/index.ts'
export default codexRuntime({ binary: process.execPath, args: [${JSON.stringify(fakeAppServer)}] })
`,
    )
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify({
        plugins: { directories: [plugins], builtin: { 'agent-loop': { config: { defaultAgent: 'codex', defaultModel: 'offline/default' } } } },
      }),
    )
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * The first in-process CLI boot in a worker loads the whole plugin graph through Vite: measured 5.8 and 6.6 s of the
 * first test's own 15 s budget on this loaded box, against 0.3–1.5 s for every boot after it, so a test's budget was
 * paying the graph before it drove anything (Q1: five timeouts with no assertion failing). Pay it once here, the way
 * chat.test.ts does; the 60 s hook timeout is for this shared boot alone.
 */
beforeAll(
  () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const dirs = yield* scratch
            yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })
          }),
          NodeServices.layer,
        ),
      ),
    ),
  60_000,
)

/** Read, then answer: no approval needed (reads are allowed in `ask` mode). */
const readScript = [
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }], usage: { inputTokens: 10, outputTokens: 3 } },
  { text: ['Done: ', 'read it.'], usage: { inputTokens: 14, outputTokens: 5 } },
]

/** Read, edit (parks on approval in `ask` mode), answer. */
const editScript = [
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
  { toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
  { text: ['Edited.'] },
]

const Line = Schema.Struct({ type: Schema.String, seq: Schema.Number, threadId: Schema.String, runId: Schema.NullOr(Schema.String) })

const Result = Schema.Struct({
  type: Schema.Literal('result'),
  subtype: Schema.String,
  is_error: Schema.Boolean,
  result: Schema.String,
  session_id: Schema.String,
  threadId: Schema.String,
  runId: Schema.NullOr(Schema.String),
  state: Schema.String,
  num_turns: Schema.Number,
  usage: Schema.Struct({ input_tokens: Schema.Number, output_tokens: Schema.Number, cached_tokens: Schema.Number }),
  total_cost_usd: Schema.Number,
  structured_output: Schema.optionalKey(Schema.Unknown),
})

const decodeResult = Schema.decodeUnknownSync(Schema.fromJsonString(Result))

const decodeLine = Schema.decodeUnknownSync(Schema.fromJsonString(Line))

/**
 * Serial on purpose: every test here boots the real CLI in this process, and eight of them at once on a loaded runner
 * starved each other past their own budgets (Q1: five timeouts with no assertion failing, 3 of 10 loaded runs). Each
 * test still takes a fresh scratch, so nothing is shared but the time, and the shared boot above keeps the plugin graph
 * out of the first test's budget (0.5–0.9 s for that test here, against 5.8–6.6 s paying it inside the run).
 */
describe('notre -p', () => {
  live(
    'stream-json from a stdin prompt: system, then deltas, tool_call, tool_result, and a completed result; seq strictly increasing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const env = yield* withScript(dirs, readScript, 'turns.json')
        const run = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', '--output-format', 'stream-json'], stdin: 'read notes.txt', env })
        assert.isTrue(run.success, run.output)
        assert.strictEqual(run.stderr, '', 'stream-json writes nothing but JSON lines on stdout')
        const lines = run.stdout
          .trim()
          .split('\n')
          .map(line => Schema.decodeUnknownSync(Schema.fromJsonString(Line))(line))
        const types = lines.map(line => line.type)
        assert.strictEqual(types[0], 'system')
        assert.strictEqual(types.at(-1), 'result')
        const order = ['delta', 'tool_call', 'tool_result', 'result'].map(type => types.indexOf(type))
        assert.deepStrictEqual(
          order,
          [...order].sort((left, right) => left - right),
          `system → delta → tool_call → tool_result → result: ${types.join(',')}`,
        )
        assert.isTrue(order.every(index => index > 0))
        for (let index = 1; index < lines.length; index++) assert.isAbove(lines[index]?.seq ?? 0, lines[index - 1]?.seq ?? 0, 'seq strictly increasing')
        assert.notInclude(types, 'run_activity', 'activity lines need --include-partial-messages')
        const result = decodeResult(run.stdout.trim().split('\n').at(-1) ?? '')
        assert.strictEqual(result.state, 'completed')
        assert.strictEqual(result.subtype, 'success')
        assert.strictEqual(result.num_turns, 2)
        assert.deepStrictEqual(result.usage, { input_tokens: 24, output_tokens: 8, cached_tokens: 0 })
      }),
    15_000,
  )

  live(
    'json prints one result whose text is exactly what text mode prints',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const text = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'read notes.txt'],
          env: yield* withScript(dirs, readScript, 'a.json'),
        })
        assert.isTrue(text.success, text.output)
        assert.strictEqual(text.stdout, 'Reading.\nDone: read it.\n')
        assert.include(text.stderr, '[tool fs.read]')
        const json = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'read notes.txt', '--output-format', 'json'],
          env: yield* withScript(dirs, readScript, 'b.json'),
        })
        assert.isTrue(json.success, json.output)
        assert.strictEqual(json.stdout.trim().split('\n').length, 1, 'one JSON document')
        assert.strictEqual(decodeResult(json.stdout).result, text.stdout)
      }),
    15_000,
  )

  live(
    '-c continues the latest thread of the project, --resume a given one; -c without a thread exits 4',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const none = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-c', '-p', 'hi'],
          env: yield* withScript(dirs, [{ text: ['x'] }], 'none.json'),
        })
        assert.strictEqual(none.exitCode, 4)
        assert.include(none.failure?.hint ?? '', 'Drop -c')
        const first = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'first', '--output-format', 'json'],
          env: yield* withScript(dirs, [{ text: ['One.'] }], 'one.json'),
        })
        const thread = decodeResult(first.stdout).threadId
        const continued = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-c', '-p', 'second', '--output-format', 'json'],
          env: yield* withScript(dirs, [{ text: ['Two.'] }], 'two.json'),
        })
        assert.strictEqual(decodeResult(continued.stdout).threadId, thread)
        const other = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'other', '--json'] })
        const otherId = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(other.stdout).id
        const resumed = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', '--resume', thread, 'third', '--output-format', 'json'],
          env: yield* withScript(dirs, [{ text: ['Three.'] }], 'three.json'),
        })
        assert.strictEqual(decodeResult(resumed.stdout).threadId, thread, '--resume ignores the newer thread')
        assert.notStrictEqual(otherId, thread)
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', thread] })
        for (const text of ['first', 'One.', 'second', 'Two.', 'third', 'Three.']) assert.include(shown.stdout, text)
      }),
    20_000,
  )

  live(
    'a parked approval without --yes and without a terminal exits 1 with both ways out; the file is untouched',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'change hello', '--output-format', 'stream-json'],
          env: yield* withScript(dirs, editScript, 'edit.json'),
        })
        assert.strictEqual(result.exitCode, 1)
        // The default stays `ask`; the hint names the explicit opt-ins, per run and per project, instead of loosening it.
        assert.include(result.failure?.hint ?? '', '--permission-mode auto-edit')
        assert.include(result.failure?.hint ?? '', 'notre config set approvals.mode auto-edit --thread ')
        assert.include(result.failure?.hint ?? '', '--yes')
        assert.include(result.failure?.hint ?? '', 'notre runs approve')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'hello world\n')
        // The parked approval's event line is an event like any other: it is flushed before the result, never after it.
        const lines = result.stdout
          .trim()
          .split('\n')
          .map(line => decodeLine(line))
        const types = lines.map(line => line.type)
        assert.strictEqual(types.at(-1), 'result', `the result line is last, after every event: ${types.join(', ')}`)
        assert.isTrue(types.includes('approval'), `the parked approval is still reported before it: ${types.join(', ')}`)
        const seqs = lines.map(line => line.seq)
        assert.deepStrictEqual(
          seqs,
          seqs.toSorted((left, right) => left - right),
          'seq is strictly increasing in output order',
        )
        const last = decodeResult(result.stdout.trim().split('\n').at(-1) ?? '')
        assert.isTrue(last.is_error)
        const runs = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list'] })
        assert.match(runs.stdout, / waitingApproval +agent\.turn /)
      }),
    15_000,
  )

  live(
    '--yes approves the edit; --permission-mode full-auto never asks',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const approved = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'change hello', '--yes'],
          env: yield* withScript(dirs, editScript, 'edit.json'),
        })
        assert.isTrue(approved.success, approved.output)
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')
        yield* dirs.write('notes.txt', 'hello world\n')
        const auto = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'change hello', '--permission-mode', 'full-auto', '--output-format', 'stream-json'],
          env: yield* withScript(dirs, editScript, 'edit2.json'),
        })
        assert.isTrue(auto.success, auto.output)
        assert.notInclude(auto.stdout, '"type":"approval"')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')
      }),
    15_000,
  )

  live(
    'the thread opt-in the parked hint names lets a headless edit on that thread run without asking',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const parked = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'change hello', '--output-format', 'json'],
          env: yield* withScript(dirs, editScript, 'edit-parked.json'),
        })
        assert.strictEqual(parked.exitCode, 1)
        const hinted = /notre config set approvals\.mode auto-edit --thread (\S+)`/u.exec(parked.failure?.hint ?? '')?.[1]
        assert.strictEqual(hinted, decodeResult(parked.stdout).threadId, 'the hint names the parked thread, ready to copy')
        // The parked call still waits for its own answer, so the opt-in is shown on a thread with nothing parked.
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'opted in'] })
        const thread = /[0-9a-f-]{36}/u.exec(created.stdout)?.[0] ?? ''
        assert.notStrictEqual(thread, '', created.output)
        const set = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', 'approvals.mode', 'auto-edit', '--thread', thread] })
        assert.isTrue(set.success, set.output)
        const opted = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', '--resume', thread, 'change hello', '--output-format', 'stream-json'],
          env: yield* withScript(dirs, editScript, 'edit-thread.json'),
        })
        assert.isTrue(opted.success, opted.output)
        assert.notInclude(opted.stdout, '"type":"approval"')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')
      }),
    15_000,
  )

  live(
    '--json-schema decodes the final answer into structured_output, and a mismatch fails',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const schema = JSON.stringify({ type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] })
        const ok = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'answer', '--json-schema', schema, '--output-format', 'json'],
          env: yield* withScript(dirs, [{ text: ['```json\n{"answer": "42"}\n```'] }], 'ok.json'),
        })
        assert.isTrue(ok.success, ok.output)
        assert.deepStrictEqual(decodeResult(ok.stdout).structured_output, { answer: '42' })
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', decodeResult(ok.stdout).threadId] })
        assert.include(shown.stdout, 'matching this JSON Schema')
        const bad = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'answer', '--json-schema', schema, '--output-format', 'json'],
          env: yield* withScript(dirs, [{ text: ['{"answer": 42}'] }], 'bad.json'),
        })
        assert.strictEqual(bad.exitCode, 1)
        assert.include(bad.failure?.message ?? '', 'does not match --json-schema')
      }),
    15_000,
  )

  live(
    '@path attaches the file, and a turn shell command sees NOTRE_THREAD_ID and NOTRE_RUN_ID',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('spec.md', 'the secret word is notrecode\n')
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'look at @spec.md', '--yes', '--output-format', 'json'],
          env: yield* withScript(
            dirs,
            [{ toolCalls: [{ name: 'shell_run', params: { command: 'echo "thread=$NOTRE_THREAD_ID run=$NOTRE_RUN_ID"' } }] }, { text: ['ok'] }],
            'env.json',
          ),
        })
        assert.isTrue(result.success, result.output)
        const summary = decodeResult(result.stdout)
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', summary.threadId, '--json'] })
        assert.include(shown.stdout, 'the secret word is notrecode', 'the mention attached the file content')
        assert.include(shown.stdout, `thread=${summary.threadId} run=${summary.runId}`, 'the shell saw the turn context')
      }),
    15_000,
  )
})

describe('notre -p with an external agent', () => {
  /**
   * The answer of an external agent is written to the thread as messages, not to the agent event stream, so a headless
   * printer that reads only the stream printed nothing: `result: ""`, `num_turns: 0`, while `notre threads messages` showed
   * the reply. A script driving `notre -p --agent codex` got an empty answer from a successful turn.
   */
  live(
    'prints the answer it posted to the thread and counts its turn',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* externalRuntime(dirs)
        const json = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'reply with the word ok', '--agent', 'claude-code', '--yes', '--output-format', 'json'],
        })
        assert.isTrue(json.success, json.output)
        const summary = decodeResult(json.stdout)
        assert.include(summary.result, 'prompt:reply with the word ok', 'the answer the CLI produced reaches `result`')
        assert.isAtLeast(summary.num_turns, 1, 'a completed external turn counts as one turn')
        const text = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'reply with the word ok', '--agent', 'claude-code', '--yes'],
        })
        assert.isTrue(text.success, text.output)
        assert.include(text.stdout, 'prompt:reply with the word ok', 'text output prints the answer too')
      }),
    // A real child process plus two CLI boots, like chat.test.ts' external turn (9.6 s measured under load).
    30_000,
  )

  /**
   * Owner 2026-12-15: no turn starts on a default, so a saved `agent-loop.defaultAgent: codex` (what setup wrote before)
   * selects nothing: the native agent stays the one a call naming none runs, and `--agent codex` runs the Codex CLI.
   */
  live(
    'a saved `agent-loop.defaultAgent` selects no runtime: `--agent codex` runs it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* codexDefaultRuntime(dirs)
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['agents', 'list'] })
        assert.isTrue(listed.success, listed.output)
        const lines = listed.stdout.trim().split('\n')
        assert.match(lines[0] ?? '', /^default\t/u, 'the native agent keeps its id')
        const codex = lines.find(line => line.startsWith('codex\t'))
        assert.isString(codex, `the runtime agent is its own entry: ${lines.join(' | ')}`)
        assert.notInclude(codex ?? '', '(default)', 'the retired setting selects no agent')

        const json = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'reply with the word ok', '--agent', 'codex', '--yes', '--output-format', 'json'],
        })
        assert.isTrue(json.success, json.output)
        const summary = decodeResult(json.stdout)
        assert.strictEqual(summary.state, 'completed')
        assert.include(summary.result, 'prompt:reply with the word ok', 'the Codex CLI answered, not the native loop')
        assert.notInclude(summary.result, 'offline fallback')
      }),
    // Two CLI boots plus a real child process (the fake Codex CLI): the same budget as the external turn above.
    30_000,
  )

  /**
   * A turn an external runtime answers brings its own account, so nothing in it may fall back to the offline demo, even
   * on a machine whose installation has no model of its own.
   */
  live(
    'a runtime agent answers on its own account, never through the offline demo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* codexDefaultRuntime(dirs)
        const runtime = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'reply with the word ok', '--agent', 'codex', '--yes'] })
        assert.isTrue(runtime.success, runtime.output)
        assert.include(runtime.stdout, 'prompt:reply with the word ok')
        assert.notInclude(runtime.output, 'offline fallback')
      }),
    // One CLI boot with a real child process (the fake Codex CLI), like the tests above.
    30_000,
  )
})

describe('notre -p on a fresh install', () => {
  live(
    'names notre setup as the next step, and never answers on the test-only offline demo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'hi'] })
        assert.isFalse(result.success, result.output)
        assert.include(result.failure?.hint ?? '', 'Run `notre setup` to connect a model')
        assert.notInclude(result.output, 'offline fallback')
      }),
    20_000,
  )
})

/**
 * The global `--json` and `--output-format` say the same thing two ways. `-p` must never answer with nothing because a
 * mode that suppresses the transcript was selected without the document that replaces it.
 */
describe('notre -p output modes', () => {
  live(
    'the global --json prints the result document instead of dropping the answer, and names the flag that picks its shape',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Answered.'] }], 'answer.json')
        const text = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'hi'], env })
        assert.isTrue(text.success, text.output)
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'hi', '--json'], env })
        assert.isTrue(result.success, result.output)
        assert.strictEqual(result.stdout.trim().split('\n').length, 1, 'one JSON document, not an empty pipe')
        const summary = decodeResult(result.stdout)
        assert.strictEqual(summary.result, text.stdout, 'the document carries the answer text mode prints, not nothing')
        assert.strictEqual(summary.subtype, 'success')
        // Guidance goes where diagnostics go, and names the flag that selects the mode explicitly.
        assert.include(result.stderr, '--output-format json')
      }),
    20_000,
  )

  live(
    'a pipe keeps the text answer byte for byte and the stream-json order, with no progress line on either',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Answer ', 'in two.'] }], 'pipe.json')
        const text = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'hi'], env })
        assert.isTrue(text.success, text.output)
        assert.strictEqual(text.stdout, 'Answer in two.\n')
        assert.notInclude(text.output, '\r')
        const streamed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'hi', '--output-format', 'stream-json'], env })
        assert.isTrue(streamed.success, streamed.output)
        assert.notInclude(streamed.output, '\r', 'a pipe gets no cursor control, in either mode')
        const lines = streamed.stdout
          .trim()
          .split('\n')
          .map(line => decodeLine(line))
        assert.strictEqual(lines[0]?.type, 'system')
        assert.strictEqual(lines.at(-1)?.type, 'result', 'the result closes the stream, as before')
        const seqs = lines.map(line => line.seq)
        assert.deepStrictEqual(
          seqs,
          seqs.toSorted((left, right) => left - right),
          'seq follows output order',
        )
      }),
    20_000,
  )
})
