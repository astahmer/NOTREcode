import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { checkout } from '@notrecode/cli-testing/checkout'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** Three scripted turns: read the file, edit it, answer. The edit parks the run on the tool approval until `--yes`. */
const script = JSON.stringify([
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }], usage: { inputTokens: 10, outputTokens: 3 } },
  { toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }], usage: { inputTokens: 12, outputTokens: 4 } },
  { text: ['Done: ', 'renamed.'], usage: { inputTokens: 14, outputTokens: 5 } },
])

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * The first in-process CLI boot in a worker loads the whole plugin graph through Vite: measured 4.3–8.5 s on a loaded
 * machine against 0.3–1.5 s for the boots after it. Pay it once here, so a test's timeout only covers its own commands;
 * the 60 s hook timeout is for this shared boot alone.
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

describe.concurrent('chat', () => {
  live(
    'an unknown agent fails with a message that names it, not an empty line',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, script)
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', 'hi', '--agent', 'nobody'],
          env: scriptFile,
        })
        assert.isFalse(result.success)
        assert.include(result.failure?.message ?? '', 'nobody')
        assert.include(result.failure?.hint ?? '', 'agents.list')
      }),
    // One CLI command; a boot after the shared one was measured at 0.3 s, and 30 s covers a loaded runner.
    30_000,
  )

  live(
    'runs a scripted turn that edits a file in the project, streaming its text deltas, approving with --yes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const scriptFile = yield* withScript(dirs, script)

        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', 'Change hello to goodbye in notes.txt', '--yes'],
          env: scriptFile,
        })

        assert.isTrue(result.success, result.output)
        // stdout carries the assistant text (one line per step); the transcript also holds stderr diagnostics.
        assert.include(result.output, 'Reading.\n')
        assert.include(result.output, 'Done: renamed.')
        assert.include(result.output, 'completed')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')

        // A thread created by the command records the project root it was created in, not null.
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })
        const created = listed.output.trim().split('\t')[0] ?? ''
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', created] })
        assert.include(shown.output, `project ${dirs.project}`)
      }),
    // A three-step turn plus two more CLI commands: 2.7 s measured under load without the shared boot, four commands
    // here, and 30 s covers a loaded runner.
    30_000,
  )

  live(
    "--permission-mode sets the new thread's approval mode before the turn, so a delegated edit never parks",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const scriptFile = yield* withScript(dirs, script)

        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', 'Change hello to goodbye in notes.txt', '--permission-mode', 'full-access'],
          env: scriptFile,
        })

        // Without --yes or a terminal the edit would park and fail (the test below): it ran because the mode was set first.
        assert.isTrue(result.success, result.output)
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')
      }),
    // One CLI command after the shared boot, like the --yes test above.
    30_000,
  )

  live(
    'a second message on the same thread continues it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const scriptFile = yield* withScript(dirs, script)
        const first = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', 'Change hello to goodbye in notes.txt', '--yes'],
          env: scriptFile,
        })
        assert.isTrue(first.success, first.output)

        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })
        const thread = listed.output.trim().split('\t')[0]
        assert.isString(thread ?? '')

        // A new invocation has its own scripted provider, so it gets its own script.
        const second = dirs.file('second.json')
        yield* dirs.writeFile(second, JSON.stringify([{ text: ['Again.'] }]))
        const continued = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', thread ?? '', 'Say it again', '--yes'],
          env: { NOTRECODE_SCRIPTED_MODEL: second },
        })
        assert.isTrue(continued.success, continued.output)
        assert.include(continued.output, 'Again.')

        const runs = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list'] })
        assert.include(runs.output, 'completed')
        assert.include(runs.output, 'agent.turn')
      }),
    // Five CLI commands on the same home: 2.7 s measured under load without the shared boot, 30 s covers a loaded runner.
    30_000,
  )

  live(
    'without --yes and without a terminal, a parked approval fails with a recovery hint',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const scriptFile = yield* withScript(dirs, script)
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', 'Change hello to goodbye in notes.txt'],
          env: scriptFile,
        })
        assert.isFalse(result.success)
        assert.include(result.failure?.message ?? '', 'needs approval')
        assert.include(result.failure?.hint ?? '', '--yes')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'hello world\n', 'the edit did not run')

        // The hint's other path: approve from another shell. That process resumes the turn on the plugins it pinned.
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list'] })
        const runId = /^([0-9a-f-]{8,36}) +waitingApproval +agent\.turn/m.exec(listed.output)?.[1] ?? ''
        assert.notStrictEqual(runId, '', listed.output)
        const rest = dirs.file('rest.json')
        yield* dirs.writeFile(rest, JSON.stringify([{ text: ['Done after approval.'] }]))
        const approved = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['runs', 'approve', runId, '--yes'],
          env: { NOTRECODE_SCRIPTED_MODEL: rest },
        })
        assert.isTrue(approved.success, approved.output)
        assert.match(approved.output, /^approved run [0-9a-f]{8} \S+ completed$/m, 'no PlanDrift: the approving command boots the plugins the turn pinned')
        // The approved edit itself is refused in this process: read receipts are per process (tools-core never allows a
        // blind write), so the model gets FileNotRead and would re-read. The turn still reached its final answer.
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })
        const threadId = shown.output.split('\t')[0] ?? ''
        assert.include((yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', threadId] })).output, 'Done after approval.')
      }),
    // Five CLI commands, one of them approving a run another command parked: 2.7 s measured under load without the
    // shared boot, 30 s covers a loaded runner.
    30_000,
  )

  live(
    'an external runtime streams its answer and finishes with its run, the run line on its own line',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const runtimes = (yield* checkout).plugin('agent-runtimes')
        // The plugin file lives inside @notrecode/agent-runtimes, so its relative import (and that package's deps) resolve.
        const plugins = path.join(runtimes, '.runtime', `chat-${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(plugins, { recursive: true })))
        yield* fs.makeDirectory(plugins, { recursive: true })
        const fakeCli = path.join(runtimes, 'test', 'fixtures', 'fake-cli.mjs')
        yield* fs.writeFileString(
          path.join(plugins, 'external.plugin.ts'),
          `import { claudeCodeRuntime } from '../../src/index.ts'
const claude = claudeCodeRuntime({ binary: process.execPath, args: [${JSON.stringify(fakeCli)}] })
export default claude
`,
        )
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { directories: [plugins] } }))

        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', 'summarize the readme', '--agent', 'claude-code', '--yes'],
        })

        assert.isTrue(result.success, result.output)
        // The answer streams as deltas; the runtime's TurnFinished closes its line before the run line.
        assert.include(result.output, 'prompt:summarize the readme')
        assert.match(result.output, /^run [0-9a-f-]{36}: completed$/m)
        const runs = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list'] })
        assert.match(runs.output, / agent\.external\.claude-code /)
      }),
    // Two CLI commands and a real child process: 9.6 s measured with eight CPU burners, where the old 4 s wall-clock
    // bound failed; 30 s covers a loaded runner.
    30_000,
  )

  live(
    'a turn on a pipe keeps its answer bytes: the pending line belongs to a terminal',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, JSON.stringify([{ text: ['Answer ', 'in two.'] }]))
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', 'hi', '--yes'],
          env: scriptFile,
        })
        assert.isTrue(result.success, result.output)
        // Exactly the deltas, then the newline that closes the step: no escape sequence, no progress byte anywhere.
        assert.strictEqual(result.stdout, 'Answer in two.\n')
        assert.notInclude(result.output, '\r')
        assert.include(result.stderr, ': completed')
      }),
    30_000,
  )
})

describe('chat on a fresh install', () => {
  live(
    'the first turn names notre setup as the next step, never answering on the test-only offline demo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'new', 'hi'] })
        assert.isFalse(result.success, result.output)
        assert.include(result.failure?.hint ?? '', 'Run `notre setup` to connect a model')
        assert.notInclude(result.output, 'offline fallback')
      }),
    30_000,
  )
})
