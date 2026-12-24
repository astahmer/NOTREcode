import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentInterrupt } from '@notrecode/agent-loop/contracts'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Archive, Codec, type ReplayRecord } from '@notrecode/replay'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import * as Terminal from 'effect/Terminal'
import { TuiReplayDivergence } from '../src/tui/divergence.ts'
import { tuiReplay, type TuiReplayRun } from '../src/tui/player.ts'
import { startTuiRecording } from '../src/tui/recorder.ts'
import { tuiReplayOperations as tuiOperations, tuiReplayProjectors as projectors } from '../src/tui/scene.ts'
import {
  tuiLoop,
  loopFrame,
  runTui,
  makeFrames,
  makeTestTerminal,
  scratchHome,
  demoPlugin,
  type Seen,
  bootedConnection,
  loadedBuiltins,
  threadScreenBuiltins,
} from '@notrecode/cli-plugin/testing/tui'

const builtins = await loadedBuiltins([...threadScreenBuiltins, 'starters'])

/**
 * A session recorded through the real loop (`runTui`, a real kernel, a real SQLite home) and replayed through the TUI's
 * own update, view and writer, with every answer served from `@notrecode/replay`'s strict scheduler. The frames are what a
 * terminal received: the cells as text and the bytes the loop wrote, so "byte-identical" is a real comparison.
 *
 * The archive and its declared frames are fixtures: `NOTRECODE_REPLAY_FIXTURES=1` records the session again and rewrites
 * them (ids and timestamps differ between recordings, so a regeneration is a new fixture, not a diff).
 */

const artifacts = `${import.meta.dirname}/__replay__`
const archiveFixture = `${artifacts}/tui-session.notrereplay`
const framesFixture = `${artifacts}/tui-session.frames.txt`
const regenerate = process.env['NOTRECODE_REPLAY_FIXTURES'] === '1'

/** One typed character, as the TUI records it: the mutation test changes which one the user pressed. */
const CharKey = Schema.Struct({
  _tag: Schema.Literal('Input'),
  event: Schema.Struct({ _tag: Schema.Literal('Key'), key: Schema.Struct({ id: Schema.Literal('char'), text: Schema.String }) }),
})

/** One synthetic paste, as the TUI records it: one input carrying the pasted text. */
const PastedText = Schema.Struct({
  _tag: Schema.Literal('Input'),
  event: Schema.Struct({ _tag: Schema.Literal('Paste'), text: Schema.String }),
})

/** The text of a recorded input that was a paste, or nothing when that input was a key, a click or a resize. */
const pastedTextOf = (record: ReplayRecord): string | undefined =>
  record.kind === 'ui-input' && Schema.is(PastedText)(record.input) ? record.input.event.text : undefined

/** The status line adds up the open thread's context; a frame never depends on a read still in flight. */
const settled = (seen: Seen) => seen.model.run === null

const writeFixture = (name: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(name), { recursive: true })
    yield* fs.writeFileString(name, text)
  })

const readFixture = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(name)
  })

/** The frames a run drew, as one file: each frame's own cells, separated so a diff names the boundary that moved. */
const framesText = (run: TuiReplayRun): string => run.frames.map(frame => `--- frame ${frame.index} ${frame.width}x${frame.height}\n${frame.text}`).join('\n\n')

/**
 * The machine the recording answers on, named the way the frames mask it: the first answer's receipt reads the host's
 * name, so a fixture recorded on one machine would carry that machine's name and replay it everywhere.
 */
const maskedMachine = Layer.effect(
  Host,
  Effect.gen(function* () {
    const host = yield* Host

    return { ...host, hostname: Effect.succeed<string | undefined>('<machine>') }
  }),
)

const recordSession = Effect.gen(function* () {
  const home = yield* scratchHome({
    // Starters is off by default and this session's draft asks for its rows: the recording keeps the call it made. The
    // landing queue ships on and its screens keep reading, so it stays off here: the session has to fall quiet to settle.
    plugins: {
      builtin: {
        starters: { enabled: true },
        'integration-queue': { enabled: false },
        'agent-loop': { config: { agents: [{ id: 'default', tools: [], approvalMode: 'ask' }] } },
      },
    },
  })
  const gate = yield* Deferred.make<void>()
  const live = yield* bootedConnection({
    home,
    project: null,
    capabilities: ['models', 'agent-loop'],
    onlyBuiltins: builtins,
    plugins: [demoPlugin(gate)],
    scripted: [{ text: ['Hello ', 'from the agent.'] }],
    platform: Layer.merge(NodeServices.layer, maskedMachine),
  })
  yield* Effect.addFinalizer(() => live.close)
  const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
  const frames = yield* makeFrames
  const recording = yield* startTuiRecording({
    size: { columns: 80, rows: 24 },
    projectors,
    producer: { name: 'notre tui', revision: 'test' },
    seed: 7,
  })
  yield* runTui({
    // Every input below is raw stdin bytes, so the session goes through the TUI's own decoder.
    connection: recording.connection(live),
    color: '256',
    input: Stream.fromQueue(term.rawInput),
    onMessage: recording.onMessage,
    onFrame: (frame, model, bytes) => Effect.andThen(recording.onFrame(loopFrame(frame, bytes)), frames.onFrame(frame, model)),
  }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

  yield* frames.until(seen => seen.model.connection === 'ready' && seen.text.includes('no threads yet'))
  yield* term.bytes('Say hello')
  yield* term.bytes('\r')
  yield* frames.until(seen => seen.text.includes('Hello from the agent.') && settled(seen), { timeoutMs: 20_000 })

  // A resize mid-session: the frame after it is 120x40, and nothing from the 80x24 frames may leak into it.
  yield* term.resize(120, 40)
  yield* frames.until(seen => seen.model.width === 120 && seen.text.includes('Hello from the agent.'))

  // A click on the thread's own row (the third: the border and the search field come first), as a real SGR mouse report:
  // the fold resolves it against the frame it drew. Opening a thread resets its context, so a context object that is not
  // the one before the click is the reload the click caused.
  const before = (yield* frames.latest)?.model.context
  yield* term.bytes('\u001b[<0;2;3M')
  yield* frames.until(seen => seen.model.selected !== null && seen.model.context !== null && seen.model.context !== before)
  // Paste: a bracketed paste is one recorded input, not bytes a replay would decode again to a different event.
  yield* term.bytes('\u000e')
  yield* frames.until(seen => seen.model.selected === null && seen.text.includes('new thread'))
  yield* term.bytes('\u001b[200~Wait for the gate\u001b[201~')
  yield* frames.until(seen => seen.text.includes('Wait for the gate'))

  // The archive must not end in the middle of a call: the recording knows what is still in flight.
  yield* recording.settled({ timeoutMs: 15_000 })

  const recorded = yield* recording.frames
  const outcome = yield* recording.finish({ durationMillis: 0 })
  assert.strictEqual(outcome.kind, 'written', 'the capture finished')
  if (outcome.kind !== 'written') return yield* Effect.die(new Error('the capture was refused'))

  return { bytes: outcome.bytes, gaps: yield* recording.gaps, lastFrame: recorded.at(-1)?.text ?? '' }
})

/** One Ctrl+C, as the TUI records it: the key that interrupts the turn in flight. */
const CtrlC = Schema.Struct({
  _tag: Schema.Literal('Input'),
  event: Schema.Struct({ _tag: Schema.Literal('Key'), key: Schema.Struct({ id: Schema.Literal('ctrl+c'), text: Schema.String }) }),
})

/** One resize, as the TUI records it: the frame boundary the interrupt's answer had not reached yet. */
const Resized = Schema.Struct({ _tag: Schema.Literal('Resized'), width: Schema.Int, height: Schema.Int })

/**
 * The test's own plugin: it holds `agent.interrupt`'s answer until the test releases it, so a recording has the Ctrl+C
 * input and its call first, a frame after it, and the answer last. That tape order is what a replay has to fold in.
 */
const heldInterrupt = (release: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'held-interrupt',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentInterrupt).around({
        name: 'hold',
        wrap: next => input => Effect.andThen(Deferred.await(release), next(input)),
      }),
    ]),
  })

/** Whether `record` is the answer the recording holds for the call `call` names. */
const answers = (record: ReplayRecord, call: string): boolean => (record.kind === 'result' || record.kind === 'fail') && record.call === call

const recordInterruption = Effect.gen(function* () {
  const home = yield* scratchHome({
    // Starters is off by default and this session's draft asks for its rows: the recording keeps the call it made. The
    // landing queue ships on and its screens keep reading, so it stays off here: the session has to fall quiet to settle.
    plugins: {
      builtin: {
        starters: { enabled: true },
        'integration-queue': { enabled: false },
        'agent-loop': { config: { agents: [{ id: 'default', tools: ['demo.wait'] }] } },
      },
    },
  })
  const gate = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const live = yield* bootedConnection({
    home,
    project: null,
    capabilities: ['models', 'agent-loop'],
    onlyBuiltins: builtins,
    plugins: [demoPlugin(gate), heldInterrupt(release)],
    scripted: [{ toolCalls: [{ name: 'demo_wait', params: {} }] }, { text: ['Gate opened.'] }],
  })
  yield* Effect.addFinalizer(() => live.close)
  const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
  const frames = yield* makeFrames
  const recording = yield* startTuiRecording({
    size: { columns: 80, rows: 24 },
    projectors,
    producer: { name: 'notre tui', revision: 'test' },
    seed: 11,
  })
  yield* runTui({
    connection: recording.connection(live),
    color: '256',
    input: Stream.fromQueue(term.rawInput),
    onMessage: recording.onMessage,
    onFrame: (frame, model, bytes) => Effect.andThen(recording.onFrame(loopFrame(frame, bytes)), frames.onFrame(frame, model)),
  }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

  yield* frames.until(seen => seen.model.connection === 'ready' && seen.text.includes('no threads yet'))
  yield* term.bytes('Wait for the gate')
  yield* term.bytes('\r')
  // A gated tool holds the turn open, so the run is in flight when Ctrl+C asks it to stop.
  yield* frames.until(seen => seen.model.run?.state === 'running' && seen.text.includes('demo.wait'))
  yield* term.bytes('\u0003')
  yield* frames.until(seen => seen.model.notice === 'interrupting')
  // The answer is still held: this boundary is recorded after the Ctrl+C and before it.
  yield* term.resize(90, 30)
  yield* frames.until(seen => seen.model.width === 90 && seen.model.notice === 'interrupting')
  yield* Deferred.succeed(release, undefined)
  yield* frames.until(seen => seen.model.notice === 'interrupted')
  // A running tool finishes before its turn ends (`agent.interrupt`), so the gate opens once the answer is on screen.
  yield* Deferred.succeed(gate, undefined)
  yield* frames.until(seen => seen.model.run === null)
  yield* recording.settled({ timeoutMs: 15_000 })

  const outcome = yield* recording.finish({ durationMillis: 0 })
  assert.strictEqual(outcome.kind, 'written', 'the capture finished')
  if (outcome.kind !== 'written') return yield* Effect.die(new Error('the capture was refused'))

  return { bytes: outcome.bytes, gaps: yield* recording.gaps }
})

describe('replay', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'records a real session, and replays it to the same frames twice',
      () =>
        Effect.gen(function* () {
          const recorded = yield* recordSession
          assert.strictEqual(
            recorded.gaps.map(gap => `${gap.operation}.${gap.field}:${gap.reason}`).join(', '),
            '',
            'every operation the session called is recordable',
          )
          if (regenerate) yield* writeFixture(archiveFixture, recorded.bytes)

          const replay = yield* tuiReplay({ loop: tuiLoop, archive: recorded.bytes, operations: tuiOperations })
          const first = yield* replay.run()
          const second = yield* replay.run()

          assert.deepStrictEqual(first.transcript, second.transcript, 'the command transcript is the same twice')
          assert.deepStrictEqual(first.produced, second.produced, 'the answered messages are the same twice')
          assert.deepStrictEqual(
            first.frames.map(frame => frame.bytes),
            second.frames.map(frame => frame.bytes),
            'the frames are byte-identical twice',
          )
          assert.strictEqual(first.frames.length, second.frames.length)
          // The pilot's own boundary: the replay reaches the frame the recording ended on, which is the cross-check that
          // the fold and the loop agree on a settled session.
          assert.include(first.frames.at(-1)?.text ?? '', 'Wait for the gate', 'the replay shows the paste the recording ended on')
          if (regenerate) yield* writeFixture(framesFixture, framesText(first))
        }),
      60_000,
    )

    it.effect(
      'the committed archive replays to its declared frames',
      () =>
        Effect.gen(function* () {
          const archive = yield* readFixture(archiveFixture)
          const declared = yield* readFixture(framesFixture)
          const replay = yield* tuiReplay({ loop: tuiLoop, archive, operations: tuiOperations })
          const run = yield* replay.run()
          assert.strictEqual(framesText(run), declared, 'the replay reached every declared cell frame')
          // 80x24 first, 120x40 after the resize, and the click landed on the thread the frame drew. The context loads
          // when the message creates the thread, again when its turn ends, and a third time because the click opens it.
          assert.isTrue(run.frames.some(frame => frame.width === 80 && frame.height === 24))
          assert.isTrue(run.frames.some(frame => frame.width === 120 && frame.height === 40))
          assert.strictEqual(run.produced.filter(tag => tag === 'ContextLoaded').length, 3, 'the click reopened the thread')
          assert.isTrue(run.transcript.includes('CreateThread'), 'the typed message created the thread')
          // The paste is one recorded input, injected as a paste rather than re-decoded from bytes the replay never saw.
          assert.deepStrictEqual(
            replay.records.flatMap(record => pastedTextOf(record) ?? []),
            ['Wait for the gate'],
            'the synthetic paste is one input',
          )
          // Overlapping replies: the fold served two calls that were in flight at the same time, in the tape order.
          const open = new Set<string>()
          let most = 0
          for (const record of replay.records) {
            if (record.kind === 'call') open.add(record.call)
            if (record.kind === 'result' || record.kind === 'fail' || record.kind === 'cancel') open.delete(record.call)
            most = Math.max(most, open.size)
          }
          assert.isAtLeast(most, 2, 'two calls were in flight at once')
          // Cancellation: the archive holds the streams the session dropped, and the replay stops them at the same
          // point a live loop did — a dropped watch ends by a `cancel` record, never by a live read.
          const cancelled = replay.records.filter(record => record.kind === 'cancel' && record.source === 'operation')
          assert.isAtLeast(cancelled.length, 1, 'the session cancelled a subscription')
          // Pending subscriptions: the watches the session ended with are the ones the replay leaves open, no more.
          assert.deepStrictEqual(run.open, ['threads'], 'the watches the session ended with are the ones left open')
        }),
      30_000,
    )

    it.effect(
      'seeking back re-folds to the frames the full run drew',
      () =>
        Effect.gen(function* () {
          const archive = yield* readFixture(archiveFixture)
          const replay = yield* tuiReplay({ loop: tuiLoop, archive, operations: tuiOperations })
          const full = yield* replay.run()
          // A user-visible boundary is a recorded input: folding up to just before one ends on the frame the full run
          // drew there, which is the equality a seek has to keep.
          const inputs = replay.records.filter(record => record.kind === 'ui-input')
          const boundary = inputs[Math.floor(inputs.length / 2)]
          assert.isDefined(boundary, 'the fixture records inputs')
          if (boundary === undefined) return yield* Effect.die(new Error('the fixture records no input'))
          const stop = boundary.seq - 1
          const seeked = yield* replay.run(stop)
          assert.deepStrictEqual(
            seeked.frames.map(frame => frame.bytes),
            full.frames.slice(0, seeked.frames.length).map(frame => frame.bytes),
            'a re-fold up to a seq equals the frames a full run drew to there',
          )
          assert.isBelow(seeked.frames.length, full.frames.length)
          // And the backward step is a fresh fold, not a live effect reversed: asking again gives the same frames.
          const again = yield* replay.run(stop)
          assert.deepStrictEqual(again.frames, seeked.frames)
        }),
      30_000,
    )

    it.effect(
      'interrupt reply follows its tape position',
      () =>
        Effect.gen(function* () {
          const recorded = yield* recordInterruption
          assert.deepStrictEqual(
            recorded.gaps.map(gap => `${gap.operation}.${gap.field}:${gap.reason}`),
            [],
            'every operation the session called is recordable',
          )
          const tape = Archive.recordsOf(yield* Codec.decodeArchive(recorded.bytes))
          const ctrlC = tape.find(record => record.kind === 'ui-input' && Schema.is(CtrlC)(record.input))
          const boundary = tape.find(record => record.kind === 'ui-input' && Schema.is(Resized)(record.input) && record.input.width === 90)
          const call = tape.find(
            (record): record is Extract<ReplayRecord, { readonly kind: 'call' }> => record.kind === 'call' && record.operation === 'agent.interrupt',
          )
          const answer = call === undefined ? undefined : tape.find(record => answers(record, call.call))
          const witness = tape.find(record => record.kind === 'witness' && record.message === 'Notice')
          assert.isDefined(call, 'the capture wrote the interrupt call: the operation has a projector')
          if (call === undefined || ctrlC === undefined || boundary === undefined || answer === undefined || witness === undefined)
            return yield* Effect.die(new Error('the tape does not hold the interruption in the order this test recorded it'))
          // The order the fold has to respect: the key, a frame the answer had not reached, the answer, then its notice.
          assert.isBelow(ctrlC.seq, boundary.seq, 'the frame boundary follows the Ctrl+C input')
          assert.isBelow(boundary.seq, answer.seq, 'and precedes the interrupt answer')
          assert.isBelow(answer.seq, witness.seq, 'the answer precedes the notice it produces')

          const replay = yield* tuiReplay({ loop: tuiLoop, archive: recorded.bytes, operations: tuiOperations })
          const full = yield* replay.run()
          // The fold draws one frame per recorded input: this is the one it drew before the boundary input.
          const beforeBoundary = full.frames[replay.records.filter(record => record.kind === 'ui-input' && record.seq < boundary.seq).length]
          assert.isDefined(beforeBoundary, 'the fold drew the boundary frame')
          assert.include(beforeBoundary?.text ?? '', 'interrupting', 'the pre-reply frame survives the fold')
          assert.strictEqual(full.produced.filter(tag => tag === 'Notice').length, 1, 'the interrupted notice lands exactly once')
          assert.isTrue(Option.isNone(full.endedAt), 'the whole run ended at a boundary, not on a missing answer')

          // A seek up to the boundary must not borrow the answer that sits after it, and must not stop the frames the
          // recording already holds: the prefix is the full run's own beginning, cut where the user cut it.
          const seeked = yield* replay.run(boundary.seq - 1)
          assert.deepStrictEqual(
            seeked.frames.map(frame => frame.bytes),
            full.frames.slice(0, seeked.frames.length).map(frame => frame.bytes),
            'a seek across the boundary equals the frames the full run drew',
          )
          assert.include(seeked.frames.at(-1)?.text ?? '', 'interrupting', 'the prefix ends on the pre-reply frame')
          assert.strictEqual(seeked.produced.filter(tag => tag === 'Notice').length, 0, 'the prefix borrows no future notice')
          assert.isTrue(Option.isNone(seeked.endedAt), 'the prefix ends where it was cut, not on a call whose answer sits past it')
        }),
      60_000,
    )

    it.effect(
      'a mutated record stops the replay with its seq and field path',
      () =>
        Effect.gen(function* () {
          const archive = yield* readFixture(archiveFixture)
          const lines = yield* Codec.decodeArchive(archive)
          const records = Archive.recordsOf(lines)
          const inputs = records.filter((record): record is Extract<ReplayRecord, { readonly kind: 'ui-input' }> => record.kind === 'ui-input')
          // Same shape, another character: the title the typed text produces no longer matches the recorded call, which is
          // the drift a strict player has to name rather than replay over.
          const typed = inputs.find(record => Schema.is(CharKey)(record.input))
          assert.isDefined(typed, 'the fixture types a character')
          if (typed === undefined) return yield* Effect.die(new Error('no typed character in the fixture'))
          const mutated: Schema.Json = { _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text: 'X' } } }
          const changed = Codec.encodeArchive(lines.map(line => (line.kind === 'ui-input' && line.seq === typed.seq ? { ...line, input: mutated } : line)))
          const replay = yield* tuiReplay({ loop: tuiLoop, archive: changed, operations: tuiOperations })
          const outcome = yield* replay.run().pipe(Effect.result)
          assert.strictEqual(outcome._tag, 'Failure', 'the replay stopped instead of replaying over a changed action')
          if (outcome._tag === 'Failure') {
            const divergence = outcome.failure
            assert.isTrue(Schema.is(TuiReplayDivergence)(divergence), 'the failure is the player divergence, not a crash')
            if (Schema.is(TuiReplayDivergence)(divergence)) {
              assert.strictEqual(divergence.path, 'input.title', 'the divergence names the field that differs')
              assert.strictEqual(divergence.operation, 'threads.create')
              const call = records.find(record => record.kind === 'call' && record.operation === 'threads.create')
              assert.strictEqual(divergence.seq, call?.seq, 'and the record the recording holds')
            }
          }
        }),
      30_000,
    )

    it.effect(
      'the archive carries no home path, no secret and no payload it did not declare',
      () =>
        Effect.gen(function* () {
          const archive = yield* readFixture(archiveFixture)
          assert.notInclude(archive, '/Users/', 'no absolute path')
          assert.notInclude(archive, 'notrecode-tui-', 'no scratch home')
          assert.notInclude(archive, 'Bearer', 'no credential header')
          const decode = yield* Codec.decodeArchive(archive)
          const manifest = Archive.manifestOf(decode)
          assert.strictEqual(manifest?.surface, 'tui')
          assert.strictEqual(Archive.footerOf(decode)?.status, 'complete', 'the fixture was recorded whole')
          const kinds = new Set(Archive.recordsOf(decode).map(record => record.kind))
          assert.isTrue(kinds.has('ui-input') && kinds.has('witness') && kinds.has('call') && kinds.has('result'), 'inputs and answers are both declared')
        }),
      30_000,
    )
  })
})
