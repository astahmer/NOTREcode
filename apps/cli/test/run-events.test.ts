import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { type RunEvent, runsWatch, type RunState, RunStates } from '@notrecode/runs/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, Ref, Schema, Stdio, Stream, Terminal, type Scope } from 'effect'
import { followRun } from '@notrecode/runs/cli/runs'
import { callerOf } from '../src/caller.ts'
import { runCli } from '../src/cli.ts'
import { bufferedOutput, Output, type OutputShape } from '../src/output.ts'
import { withCliRuntime } from '../src/runtime.ts'
import { turns, type TurnEvent } from '@notrecode/agent-loop/cli/turn'
import { type CliRunOptions, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const script = JSON.stringify([{ text: ['Counted.'], usage: { inputTokens: 40, outputTokens: 10 } }])

/** A terminal nothing reads: the turn does not prompt (the approval policy approves). */
const quietTerminal = Layer.effect(
  Terminal.Terminal,
  Effect.succeed(
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die('not a terminal'),
      readInput: Effect.die('not a terminal'),
      readLine: Effect.die('not a terminal'),
      display: () => Effect.void,
    }),
  ),
)

/** What the CLI's own harness provides for one command, minus the command: the test drives the turn itself. */
const environment = (dirs: { readonly home: string; readonly project: string; readonly script: string }) =>
  Layer.mergeAll(
    ConfigProvider.layer(
      ConfigProvider.fromEnv({
        env: {
          HOME: dirs.home,
          NOTRECODE_HOME: dirs.home,
          NOTRECODE_PROJECT: dirs.project,
          NOTRECODE_SHARED_SERVER: 'off',
          NOTRECODE_SCRIPTED_MODEL: dirs.script,
        },
      }),
    ),
    Stdio.layerTest({ stdin: Stream.make(new Uint8Array()), stdinIsTerminal: Effect.succeed(false), stdoutIsTerminal: Effect.succeed(false) }),
    quietTerminal,
  )

/**
 * A journal follower must not lose lines. `notre chat new` forks a follower over `runs.watch` and interrupts it the moment
 * the run settles, so events it had read but not yet rendered were dropped: on a loaded machine the activity lines of an
 * otherwise identical recording came and went.
 */
describe('a turn prints every run event the journal holds', () => {
  live(
    'a run that settles before the renderer caught up still prints every activity line',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-run-events-' })
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        const scriptFile = path.join(root, 'turns.json')
        for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
        yield* fs.writeFileString(scriptFile, script)
        const buffered = yield* bufferedOutput
        const events: Array<TurnEvent> = []
        const outcome = yield* withCliRuntime(({ kernel }) =>
          Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'run events' })
            // The renderer is slower than the run: 60 ms per event leaves the follower behind when the run settles.
            const run = yield* turns.run({
              kernel: callerOf(kernel),
              threadId: thread.id,
              start: { _tag: 'message', parts: [{ _tag: 'Text', text: 'count the files' }] },
              agent: undefined,
              model: undefined,
              decide: () => Effect.succeed('approve'),
              // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the regression needs a renderer really slower than the run, in real time
              emit: ({ event }) => Effect.sleep('60 millis').pipe(Effect.andThen(Effect.sync(() => events.push(event)))),
            })
            const journal = yield* kernel.stream(runsWatch, { runId: run.run.runId }).pipe(
              Stream.takeUntil(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
              Stream.runCollect,
            )

            return { run, journal: Array.from(journal) }
          }),
        ).pipe(Effect.provide(Layer.mergeAll(buffered.layer, environment({ home, project, script: scriptFile }))))
        assert.strictEqual(outcome.run.run.state, 'completed')
        const described = (event: RunEvent) =>
          event.event._tag === 'Activity'
            ? [`${event.event.name}:${event.event.status}`]
            : event.event._tag === 'Lifecycle'
              ? [`state:${event.event.state}`]
              : []
        const printed = events.flatMap(event =>
          event.type === 'run_activity' ? [`${event.name}:${event.status}`] : event.type === 'run' ? [`state:${event.state}`] : [],
        )
        const journaled = outcome.journal.flatMap(described)
        // In order, none dropped: the interrupted follower used to lose its tail.
        assert.deepStrictEqual(printed, journaled)
      }),
    // One boot of the full CLI profile plus a scripted turn whose renderer is deliberately slow.
    30_000,
  )
})

interface Followed {
  /** Everything the watcher printed on stdout, in order. */
  readonly stdout: string
  readonly stderr: string
  /** True when the command ended on its own instead of being stopped by the signal. */
  readonly exited: boolean
}

/**
 * Runs a streaming command and stops it on a signal: a row `until` accepts, or a `stopWhen` Deferred a peer completes.
 * A watch has no natural end (it keeps tailing), so nothing but a signal decides when it has printed enough.
 */
const follow = (
  options: CliRunOptions & { readonly until?: (stdout: string) => boolean; readonly stopWhen?: Deferred.Deferred<void> },
): Effect.Effect<Followed, never, Scope.Scope> =>
  Effect.gen(function* () {
    const stdout = yield* Ref.make('')
    const stderr = yield* Ref.make('')
    const stopped = yield* Deferred.make<void>()
    const sink: OutputShape = {
      write: text => Ref.update(stdout, current => current + text),
      line: text =>
        Ref.update(stdout, current => `${current}${text === undefined ? '' : text}\n`).pipe(
          Effect.andThen(Ref.get(stdout)),
          Effect.flatMap(latest => (options.until?.(latest) === true ? Deferred.succeed(stopped, undefined).pipe(Effect.asVoid) : Effect.void)),
        ),
      status: text => Ref.update(stderr, current => (text === undefined ? current : `${current}${text}\n`)),
      diagnostic: text => Ref.update(stderr, current => current + text),
    }
    const layer = Layer.mergeAll(
      NodeServices.layer,
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: options.project, NOTRECODE_SHARED_SERVER: 'off', ...options.env },
        }),
      ),
      Stdio.layerTest({ stdin: Stream.make(new Uint8Array()), stdinIsTerminal: Effect.succeed(false), stdoutIsTerminal: Effect.succeed(false) }),
      quietTerminal,
      Layer.succeed(Output, sink),
    )
    const fiber = yield* Effect.forkScoped(Effect.exit(runCli(options.args)).pipe(Effect.provide(layer)))
    const signal = options.stopWhen === undefined ? Deferred.await(stopped) : Effect.raceFirst(Deferred.await(stopped), Deferred.await(options.stopWhen))
    const ended = yield* Effect.raceFirst(signal.pipe(Effect.as('signal' as const)), Fiber.await(fiber).pipe(Effect.as('exit' as const)))
    yield* Fiber.interrupt(fiber)

    return { stdout: yield* Ref.get(stdout), stderr: yield* Ref.get(stderr), exited: ended === 'exit' }
  })

const ChatRun = Schema.fromJsonString(Schema.Struct({ runId: Schema.String }))
const Record = Schema.fromJsonString(
  Schema.Struct({ cursor: Schema.Number, runId: Schema.String, event: Schema.Struct({ _tag: Schema.String, state: Schema.optionalKey(Schema.String) }) }),
)

/**
 * A journal row is the command's result, so `--quiet` — which drops human success output — must drop it for a person and
 * keep it for a script: `--json` is data, and quiet never touches data (plans/13-cli.md, the shared options table).
 */
describe('notre runs watch: the rows a script needs survive --quiet', () => {
  live(
    'a human row prints by default, --json keeps every cursor under --quiet, and quiet alone prints nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = dirs.file('turns.json')
        yield* dirs.writeFile(scriptFile, JSON.stringify([{ text: ['Counted.'] }]))
        const watched = { home: dirs.home, project: dirs.project, env: { NOTRECODE_SCRIPTED_MODEL: scriptFile } }
        const chat = yield* runCliIn({ ...watched, args: ['chat', 'new', 'counted', '--yes', '--json'] })
        assert.isTrue(chat.success, chat.output)
        const { runId } = yield* Schema.decodeUnknownEffect(ChatRun)(chat.stdout)

        // The quiet human watch is stopped by a peer that reads the same journal to its last row, under --json --quiet.
        const stopQuiet = yield* Deferred.make<void>()
        const quiet = yield* Effect.forkScoped(follow({ ...watched, args: ['runs', 'watch', runId, '--quiet'], stopWhen: stopQuiet }))
        const json = yield* follow({ ...watched, args: ['runs', 'watch', runId, '--json', '--quiet'], until: stdout => stdout.includes('"state":"completed"') })
        yield* Deferred.succeed(stopQuiet, undefined)
        const quieted = yield* Fiber.join(quiet)
        assert.isFalse(json.exited, 'the peer is stopped by its own row, not by the command ending')

        const records = yield* Effect.forEach(json.stdout.trim().split('\n'), line => Schema.decodeUnknownEffect(Record)(line))
        const cursors = records.map(record => record.cursor)
        assert.isAbove(cursors.length, 1, json.stdout)
        assert.deepStrictEqual(
          cursors,
          cursors.map((_, index) => (cursors[0] ?? 0) + index),
          'every journal position once, oldest first: --quiet keeps the records a resume needs',
        )
        assert.deepInclude(records.at(-1)?.event, { _tag: 'Lifecycle', state: 'completed' })
        assert.isTrue(
          records.every(record => record.runId === runId),
          'one run’s journal, nothing synthetic',
        )

        // The default human watch prints those same events as rows, so quiet printing none is a decision, not an empty journal.
        const human = yield* follow({ ...watched, args: ['runs', 'watch', runId], until: stdout => stdout.includes('✓ completed') })
        assert.match(human.stdout, /✓ completed in /u)
        assert.strictEqual(quieted.stdout, '', '--quiet hides the human rows a watcher prints')
        assert.strictEqual(quieted.stderr, '', 'and adds no chatter of its own')
      }),
    // Four boots of the CLI profile on one scratch home (a scripted turn, then three watchers).
    60_000,
  )
})

/** A journal entry as `runs.watch` yields it: one run, one cursor, one stamp. */
const runId = '6fa197dc-1111-4a2a-9a2a-2b2b2b2b2b2b'
const threadId = 'c5c38cc0-2222-4b3b-8b3b-3c3c3c3c3c3c'
const started = Date.UTC(2026, 10, 29, 12, 0, 0)
let cursor = 0

const lifecycle = (offset: number, state: RunState, reason: string | null = null): RunEvent => ({
  cursor: (cursor += 1),
  runId,
  at: started + offset,
  event: { _tag: 'Lifecycle', state, reason, pendingApproval: null },
})

const activity = (offset: number, name: string, status: 'started' | 'committed' | 'failed' | 'skipped'): RunEvent => ({
  cursor: (cursor += 1),
  runId,
  at: started + offset,
  event: { _tag: 'Activity', name, idempotencyKey: name, status, error: null },
})

/** The clock spelling the block uses, spelled independently of it: the local `HH:MM:SS` of a stamp. */
const clock = (at: number) => new Date(at).toTimeString().slice(0, 8)

describe('a followed run prints one block a person reads', () => {
  it('names the run once, then one line per step and the state it ended in, inside 80 columns', () => {
    const view = followRun({ runId, kind: 'agent.turn', threadId, createdAt: started })
    const lines = [
      lifecycle(0, 'queued'),
      lifecycle(100, 'running'),
      activity(150, 'step:1:model', 'started'),
      activity(200, 'step:1:model', 'committed'),
      activity(210, 'step:1:pending', 'started'),
      activity(220, 'step:1:pending', 'committed'),
      activity(230, 'step:1:review', 'started'),
      activity(240, 'step:1:review', 'committed'),
      activity(250, 'step:1:close', 'started'),
      activity(400, 'step:1:close', 'committed'),
      lifecycle(400, 'completed'),
    ].flatMap(entry => view.lines(entry))
    assert.deepStrictEqual(lines, [
      'run 6fa197dc · agent.turn · thread c5c38cc0',
      `${clock(started)}  queued`,
      `${clock(started + 100)}  running`,
      `${clock(started + 150)}  step 1  model ✓  pending ✓  review ✓  close ✓`,
      `${clock(started + 400)}  ✓ completed in 400ms`,
    ])
    for (const line of lines) assert.isAtMost(presentation.cellWidth(line), 80, line)
  })

  it('says why a run failed, and when it was cancelled, instead of only that it ended', () => {
    const failed = followRun({ runId, kind: 'agent.turn', threadId: null, createdAt: started })
    const block = [lifecycle(0, 'running'), lifecycle(2_400, 'failed', 'the model refused')].flatMap(entry => failed.lines(entry))
    assert.deepStrictEqual(block, [
      // No thread: the header names the run and its kind, and drops the part it does not know.
      'run 6fa197dc · agent.turn',
      `${clock(started)}  running`,
      `${clock(started + 2_400)}  ✗ failed · the model refused in 2.4s`,
    ])

    const cancelled = followRun({ runId, kind: 'agent.turn', threadId, createdAt: started })
    assert.deepStrictEqual(cancelled.lines(lifecycle(61_000, 'cancelled')), [
      'run 6fa197dc · agent.turn · thread c5c38cc0',
      `${clock(started + 61_000)}  ✗ cancelled in 1m 01s`,
    ])
  })

  it('closes a step when an approval interrupts it, so a parked run says what it got through', () => {
    const view = followRun({ runId, kind: 'agent.turn', threadId, createdAt: started })
    const parked = [
      lifecycle(0, 'running'),
      activity(10, 'step:2:model', 'committed'),
      activity(20, 'step:2:tool:0:fs.edit', 'started'),
      lifecycle(30, 'waitingApproval', 'fs.edit notes.txt'),
    ].flatMap(entry => view.lines(entry))
    assert.deepStrictEqual(parked, [
      'run 6fa197dc · agent.turn · thread c5c38cc0',
      `${clock(started)}  running`,
      `${clock(started + 10)}  step 2  model ✓  tool:0:fs.edit ›`,
      `${clock(started + 30)}  waitingApproval · fs.edit notes.txt`,
    ])
    // Once answered the run carries on in the same step: the rest of the step is its own line, not a rebuilt one.
    const resumed = [activity(40, 'step:2:tool:0:fs.edit', 'committed'), lifecycle(400, 'completed')].flatMap(entry => view.lines(entry))
    assert.deepStrictEqual(resumed, [`${clock(started + 40)}  step 2  tool:0:fs.edit ✓`, `${clock(started + 400)}  ✓ completed in 400ms`])
  })
})

describe('notre runs watch stops when the run stops', () => {
  live(
    'a run that already ended prints its block and returns, instead of waiting for events that cannot arrive',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Counted.'] }])
        const done = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'new', 'count the files', '--yes', '--json'], env })
        assert.isTrue(done.success, done.output)
        const { runId: settled } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ runId: Schema.String })))(done.stdout)
        const watched = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'watch', settled], env }).pipe(
          Effect.timeoutOption('20 seconds'),
        )
        assert.isTrue(Option.isSome(watched), 'a follow of a finished run returned; it used to wait forever for a terminal entry it had already replayed')
        const follow = Option.getOrThrow(watched)
        assert.isTrue(follow.success, follow.output)
        const lines = follow.stdout.split('\n').filter(line => line !== '')
        assert.match(lines[0] ?? '', /^run [0-9a-f]{8} · agent\.turn · thread [0-9a-f]{8}$/u)
        assert.match(lines[1] ?? '', /^\d{2}:\d{2}:\d{2}  queued$/u)
        assert.match(lines.at(-1) ?? '', /^\d{2}:\d{2}:\d{2}  ✓ completed in \d/u)
        for (const line of lines) assert.isAtMost(presentation.cellWidth(line), 80, line)
        // Evidence beside the feature: the block a person reads, with the two ids the header names as placeholders.
        const [header, ...block] = lines
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'runs-watch',
          command: 'notre runs watch <id>',
          text: [(header ?? '').replace(/^run [0-9a-f]{8} · (\S+) · thread [0-9a-f]{8}$/u, 'run <run> · $1 · thread <thread>'), ...block].join('\n'),
          replace: [],
        })
      }),
    // Two boots of the full CLI profile, one scripted turn, and a follow that must return on its own.
    60_000,
  )
})
