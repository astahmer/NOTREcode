import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { RunSummary } from '@notrecode/runs/contracts'
import { Effect, Fiber, Layer, type Scope, Stdio, Stream } from 'effect'
import { bufferedOutput } from '../src/output.ts'
import { CliSettings, type CliSettingsShape } from '../src/settings.ts'
import { type TurnEvent, turns } from '@notrecode/agent-loop/cli/turn'
import { turnRender } from '@notrecode/agent-loop/cli/turn-render'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const settingsOf = (verbose: boolean): CliSettingsShape => ({ json: false, quiet: false, color: false, verbose })

/** What this process writes to a terminal: `color` is the CLI's own answer to "may I emit ANSI" (`settings.color`). */
const onATerminal: CliSettingsShape = { json: false, quiet: false, color: true, verbose: false }

/** The pending line a terminal gets for the model phase of step 1, and the erase that takes it back. */
const pendingLine = '\r[step 1: waiting for the model]\u001b[K'
const erasePendingLine = '\r\u001b[K'

/** The stderr a turn writes for these events, with `--verbose` on or off. */
const rendered = (events: ReadonlyArray<TurnEvent>, verbose: boolean) =>
  Effect.gen(function* () {
    const buffered = yield* bufferedOutput
    yield* Effect.forEach(events, event => turnRender.textRenderer(() => '')({ runId: 'run-1', event }), { discard: true }).pipe(
      Effect.provide(buffered.layer),
      Effect.provideService(CliSettings, settingsOf(verbose)),
    )
    return yield* buffered.stderr
  })

const activity: TurnEvent = { type: 'run_activity', name: 'step:1:model', status: 'started', error: null }

describe('turn rendering', () => {
  it.live('a normal turn carries no run trace: activity steps and queued/running stay out of stderr', () =>
    Effect.gen(function* () {
      const stderr = yield* rendered([activity, { type: 'run', state: 'queued', reason: null }, { type: 'run', state: 'running', reason: null }], false)
      assert.strictEqual(stderr, '')
    }),
  )

  it.live("a failed run prints its state once and an approval still prints; the failure sentence is the command's to render", () =>
    Effect.gen(function* () {
      const stderr = yield* rendered(
        [
          { type: 'run', state: 'completed', reason: null },
          { type: 'approval', callId: 'c1', reason: 'shell.run: node add.test.js' },
          { type: 'run', state: 'failed', reason: 'boom' },
        ],
        false,
      )
      assert.notInclude(stderr, '[run completed]')
      assert.include(stderr, '[approval needed: shell.run: node add.test.js]')
      assert.include(stderr, '[run failed]')
      // One failure, one sentence: the reason is not spliced into the state line on top of the command's error line.
      assert.notInclude(stderr, 'boom')
    }),
  )

  it.live('a tool call keeps its line: the answer is calm, not silent', () =>
    Effect.gen(function* () {
      const stderr = yield* rendered([{ type: 'tool_call', callId: 'c1', operationId: 'fs.read', input: {} }], false)
      assert.include(stderr, '[tool fs.read]')
    }),
  )

  it.live('a successful tool result confirms the call finished', () =>
    Effect.gen(function* () {
      const stderr = yield* rendered([{ type: 'tool_result', callId: 'c1', isError: false }], false)
      assert.include(stderr, '[done]')
    }),
  )

  it.live('--verbose shows the run trace the default hides', () =>
    Effect.gen(function* () {
      const stderr = yield* rendered([activity, { type: 'run', state: 'queued', reason: null }], true)
      assert.include(stderr, '[run activity step:1:model started]')
      assert.include(stderr, '[run queued]')
    }),
  )
})

describe('notre -p text mode', () => {
  live(
    'stderr carries no run activity by default; --verbose brings the trace back',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Quiet answer.'] }])
        const quiet = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'hi'],
          env,
        })
        assert.isTrue(quiet.success, quiet.output)
        assert.include(quiet.stdout, 'Quiet answer.')
        assert.notInclude(quiet.stderr, '[run activity')
        assert.notInclude(quiet.stderr, '[run queued]')
        // One status line for one answer: `run <id>: completed`, printed by the command, never a second marker beside it.
        assert.strictEqual(quiet.stderr.match(/completed/gu)?.length, 1, quiet.stderr)
        assert.include(quiet.stderr, ': completed')

        const verbose = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'hi', '--verbose'],
          env,
        })
        assert.isTrue(verbose.success, verbose.output)
        assert.include(verbose.stderr, '[run activity step:1:model started]')
      }),
    20_000,
  )
})

/** One step that answers: the model phase, its first chunk, then the end of the turn. */
const scriptedWalk: ReadonlyArray<TurnEvent> = [
  { type: 'step_start', step: 1 },
  { type: 'delta', text: 'Answer.' },
  { type: 'turn_finish', stopReason: 'stop' },
]

/** Everything a turn wrote, in write order: what a person's screen received from both streams. */
const walked = (events: ReadonlyArray<TurnEvent>, settings: CliSettingsShape) =>
  Effect.gen(function* () {
    const buffered = yield* bufferedOutput
    yield* Effect.gen(function* () {
      const progress = yield* turnRender.progress
      const transcript = turns.transcript()
      yield* Effect.forEach(events, event => turnRender.textRenderer(transcript.push, progress)({ runId: 'run-1', event }), { discard: true })
    }).pipe(Effect.provide(buffered.layer), Effect.provideService(CliSettings, settings))

    return { transcript: yield* buffered.text, stdout: yield* buffered.stdout, stderr: yield* buffered.stderr }
  })

/**
 * The one line of a turn that is progress and not answer: a model call prints nothing for as long as it runs, so a
 * terminal gets one line naming the phase and the step it is on, erased before whatever is written next. A pipe keeps
 * its bytes, JSON keeps its document.
 */
describe('the pending phase of a turn', () => {
  live('a terminal gets one line for the model phase, erased before the answer it was waiting for', () =>
    Effect.gen(function* () {
      const turn = yield* walked(scriptedWalk, onATerminal)
      // One line, one erase, then the answer: the first chunk is never written over a progress line.
      assert.strictEqual(turn.stderr, `${pendingLine}${erasePendingLine}`)
      assert.strictEqual(turn.stdout, 'Answer.\n')
      assert.strictEqual(turn.transcript, `${pendingLine}${erasePendingLine}Answer.\n`)
    }),
  )

  live('a pipe keeps its bytes: no line, no escape sequence', () =>
    Effect.gen(function* () {
      const turn = yield* walked(scriptedWalk, settingsOf(false))
      assert.strictEqual(turn.stderr, '')
      assert.strictEqual(turn.stdout, 'Answer.\n')
    }),
  )

  live('--json and --quiet never draw the line: a person asked not to be watched in those modes', () =>
    Effect.gen(function* () {
      const json = yield* walked(scriptedWalk, { ...onATerminal, json: true })
      assert.strictEqual(json.stderr, '')
      const quiet = yield* walked(scriptedWalk, { ...onATerminal, quiet: true })
      assert.strictEqual(quiet.stderr, '')
    }),
  )

  live('a failing run erases the line before the line that names the failure', () =>
    Effect.gen(function* () {
      const turn = yield* walked(
        [
          { type: 'step_start', step: 1 },
          { type: 'run', state: 'failed', reason: 'boom' },
        ],
        onATerminal,
      )
      assert.strictEqual(turn.stderr, `${pendingLine}${erasePendingLine}[run failed]\n`)
    }),
  )

  live('an interrupted turn leaves no pending line behind: Ctrl-C erases it with the rest', () =>
    Effect.gen(function* () {
      const buffered = yield* bufferedOutput
      yield* Effect.gen(function* () {
        const progress = yield* turnRender.progress
        yield* progress.on({ type: 'step_start', step: 1 })
        const turn = yield* Effect.forkChild(turnRender.withProgress(progress, Effect.never), { startImmediately: true })
        yield* Fiber.interrupt(turn)
      }).pipe(Effect.provide(buffered.layer), Effect.provideService(CliSettings, onATerminal))
      assert.strictEqual(yield* buffered.stderr, `${pendingLine}${erasePendingLine}`)
    }),
  )
})

/**
 * A turn parked on a pipe prints the command that answers it (M2 of the daily-driver report): `notre runs approve <id>`
 * refuses to run on a pipe unless it is told `--yes`, so the hint the user copies must already carry it.
 */
describe('the parked-turn hint on a pipe', () => {
  const parked: RunSummary = {
    runId: 'run-1',
    kind: 'agent.turn',
    threadId: 'thread-1',
    state: 'waitingApproval',
    reason: null,
    pendingApproval: null,
    pendingWait: null,
    createdAt: 0,
    updatedAt: 0,
  }

  live('prints the approve command with --yes, since runs approve cannot ask on a pipe either', () =>
    Effect.gen(function* () {
      const buffered = yield* bufferedOutput
      const failure = yield* Effect.flip(
        turnRender.oneShotDecide({ yes: false, interactive: true })({ key: 'approval:step:2', reason: 'fs.edit src/a.ts' }, parked),
      ).pipe(
        Effect.provide(buffered.layer),
        Effect.provide(Layer.mergeAll(Stdio.layerTest({ stdin: Stream.make(new Uint8Array()), stdinIsTerminal: Effect.succeed(false) }), NodeServices.layer)),
      )
      assert.include(failure.message, 'stdin is not a terminal')
      assert.include(failure.hint, '`notre runs approve run-1 --yes`')
    }),
  )

  /**
   * qs-2026-12-11 row 3: an agent CLI that asked mid-turn is answered through the drive in this process. Failing here
   * ended that drive, so the printed `notre runs approve` found a run that had already failed.
   */
  live('a live wait on a pipe waits for an answer given elsewhere and names the command, instead of failing the run', () =>
    Effect.gen(function* () {
      const buffered = yield* bufferedOutput
      const answer = yield* turnRender
        .oneShotDecide({ yes: false, interactive: true })(
          { key: 'cli:toolu-w:abc', reason: 'claude-code wants to run Write', live: true },
          { ...parked, kind: 'agent.external.claude-code' },
        )
        .pipe(
          Effect.provide(buffered.layer),
          Effect.provide(Layer.mergeAll(Stdio.layerTest({ stdin: Stream.make(new Uint8Array()), stdinIsTerminal: Effect.succeed(false) }), NodeServices.layer)),
        )
      assert.strictEqual(answer, 'elsewhere')
      assert.include(yield* buffered.stderr, '`notre runs approve run-1 --yes`')
    }),
  )
})

/** The REPL's `transcript` look (`cli-repl.look`): one column, tool lines with their result, the answer under its `●`. */
describe('the transcript look of a turn', () => {
  const toolTurn: ReadonlyArray<TurnEvent> = [
    { type: 'step_start', step: 1 },
    { type: 'tool_call', callId: 'c1', operationId: 'fs.read', input: { path: 'src/index.ts', limit: 40 } },
    { type: 'tool_result', callId: 'c1', isError: false },
    { type: 'step_start', step: 2 },
    { type: 'delta', text: 'It exports ' },
    { type: 'delta', text: 'one function.' },
    { type: 'turn_finish', stopReason: 'stop' },
  ]

  // Planted fault: drop the `look` argument and the bracketed `[tool fs.read]` / `[step 1: …]` lines come back.
  live('draws each tool call on a ● line with its result under it, a ✻ Working line, and opens the answer once with ●', () =>
    Effect.gen(function* () {
      const buffered = yield* bufferedOutput
      yield* Effect.gen(function* () {
        const progress = yield* turnRender.progressIn('transcript')
        const transcript = turns.transcript()
        const render = turnRender.textRenderer(transcript.push, progress, true, 'transcript')
        yield* Effect.forEach(toolTurn, event => render({ runId: 'run-1', event }), { discard: true })
      }).pipe(Effect.provide(buffered.layer), Effect.provideService(CliSettings, onATerminal))
      const stderr = yield* buffered.stderr
      assert.include(stderr, '\r✻ Working… (step 1 · Ctrl-C to interrupt)\u001b[K')
      assert.include(stderr, '\n● fs.read(src/index.ts)')
      assert.include(stderr, '  ⎿  done')
      assert.notInclude(stderr, '[tool')
      assert.strictEqual(yield* buffered.stdout, '\n● It exports one function.\n')
    }),
  )

  it('cuts a long argument and names a call with no text argument by its operation alone', () => {
    assert.strictEqual(turnRender.toolLine('shell.run', { command: `echo ${'x'.repeat(80)}` }).length, 'shell.run()'.length + 60)
    assert.strictEqual(turnRender.toolLine('runs.list', { limit: 5 }), 'runs.list')
  })
})
