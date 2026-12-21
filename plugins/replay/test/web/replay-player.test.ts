import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentEvents, agentsList, agentRun } from '@notrecode/agent-loop/contracts'
import { runsList } from '@notrecode/runs/contracts'
import { messagesSend, messagesWatch } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { ReplayViewDivergence, threadReplay, type ReplayRun, type ThreadReplay } from '../../src/web/player.ts'
import { provideRecordedReads } from '../../src/web/recorded-reads.ts'

provideRecordedReads()

/**
 * The web pilot: a `.notrereplay` drives the real thread view (`views/thread-view.ts`) — its dispatch, its Commands and its
 * Subscriptions — with `@notrecode/replay`'s strict connection answering instead of a kernel. These cases hold the
 * behaviour the pilot claims: a whole recorded turn renders, two executions produce the same waypoints, seeking back is a
 * re-fold of the same inputs, the generated Messages are checked once and never injected twice, and a recording that no
 * longer matches what the page does stops the run with a nameable divergence.
 */

const operations = [agentsList, messagesWatch, agentEvents, runsList, messagesSend, agentRun]

const archiveOf = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.readFileString(path.join(import.meta.dirname, 'fixtures', 'replay', name))
  }).pipe(Effect.provide(NodeServices.layer))

const replayOf = (archive: string) => threadReplay({ archive, operations })

const played = (replay: ThreadReplay): Effect.Effect<ReplayRun, ReplayViewDivergence> => replay.run()

const textOf = (run: ReplayRun): ReadonlyArray<string> =>
  run.model.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))

const divergenceOf = (effect: Effect.Effect<unknown, ReplayViewDivergence>) =>
  Effect.gen(function* () {
    const failure = yield* effect.pipe(Effect.flip)

    assert.instanceOf(failure, ReplayViewDivergence)
    return failure
  })

describe('a recorded turn plays through the real thread view', () => {
  it.effect('the whole turn renders: the posted answer, the live preview, the run, and the profile it read', () =>
    Effect.gen(function* () {
      const replay = yield* replayOf(yield* archiveOf('thread-turn.notrereplay'))
      const run = yield* played(replay)

      assert.strictEqual(replay.thread.threadId, 't1', 'the thread is read from the recording, not passed in')
      assert.strictEqual(run.model.threadId, 't1')
      assert.strictEqual(run.model.replay, true, 'playback replaces the live kept streams (views/thread-view.ts)')
      assert.strictEqual(run.model.me, 'replay', 'the context read answered as the viewer the archive names')
      assert.deepStrictEqual(
        run.model.messages.map(message => message.seq),
        [1, 2],
        'the snapshot and the posted answer, in the order the two streams delivered them',
      )
      assert.deepStrictEqual(textOf(run), ['Hello there', 'Hi there'])
      assert.strictEqual(run.model.runId, 'run-1')
      assert.strictEqual(run.model.busy, false, 'the recorded TurnFinished ended the turn')
      assert.strictEqual(run.model.live.text, 'Hi there', 'the preview kept both deltas in order')
      assert.strictEqual(run.model.error, '')
    }),
  )

  it.effect('the generated Messages are the ones the recording names, each produced once', () =>
    Effect.gen(function* () {
      const replay = yield* replayOf(yield* archiveOf('thread-turn.notrereplay'))
      const run = yield* played(replay)
      const witnesses = replay.records.filter(record => record.kind === 'witness').map(record => record.message)
      assert.deepStrictEqual(run.produced, witnesses, 'a witness is checked where the Message is generated, never injected')
      assert.strictEqual(run.model.messages.filter(message => message.id === 'm2').length, 1, 'the delta landed once')
    }),
  )

  it.effect('the record kinds this pilot does not play are reported, not silently dropped', () =>
    Effect.gen(function* () {
      const replay = yield* replayOf(yield* archiveOf('thread-turn.notrereplay'))
      const run = yield* played(replay)
      // Shell render boundaries are the shell's, and the pilot does not claim frame fidelity (plan 3.1.5).
      assert.deepStrictEqual(run.unsupported, ['render:27'])
    }),
  )

  it.effect('two executions of one archive produce the same waypoints', () =>
    Effect.gen(function* () {
      const archive = yield* archiveOf('thread-turn.notrereplay')
      const first = yield* played(yield* replayOf(archive))
      const second = yield* played(yield* replayOf(archive))
      assert.deepStrictEqual(second.markers, first.markers, 'the same recording, twice, is the same page')
      assert.deepStrictEqual(second.produced, first.produced)
      assert.deepStrictEqual(second.model, first.model)
    }),
  )

  it.effect('seeking back re-folds the same inputs from a clean view', () =>
    Effect.gen(function* () {
      const replay = yield* replayOf(yield* archiveOf('thread-turn.notrereplay'))
      const full = yield* played(replay)
      const firstDispatch = full.markers[0]
      assert.isDefined(firstDispatch)
      if (firstDispatch === undefined) return
      const seeked = yield* replay.run(firstDispatch.seq)
      assert.deepStrictEqual(seeked.model, firstDispatch.model, 'the same waypoint, from a fresh connection and clock')
      assert.deepStrictEqual(
        seeked.markers.map(marker => marker.seq),
        [firstDispatch.seq],
        'the fold stops at the record asked for',
      )
    }),
  )

  it.effect('a perturbed input stops the run where the recording and the page disagree', () =>
    Effect.gen(function* () {
      const archive = yield* archiveOf('thread-turn.notrereplay')
      // The same page, typing something else: the recorded call no longer matches what the view sends.
      const perturbed = archive.replace('"value":"Hello there"', '"value":"Hello again"')
      assert.notStrictEqual(perturbed, archive, 'the fixture holds the input this case perturbs')
      const replay = yield* replayOf(perturbed)
      const failure = yield* divergenceOf(played(replay))
      assert.strictEqual(failure.kind, 'mismatch')
      assert.strictEqual(failure.path, 'witness.message')
      assert.strictEqual(failure.expected, 'StartedRun', 'the recording says the send started a run')
      assert.strictEqual(failure.actual, 'SendFailed', 'the page failed the send instead: it shows the drift, never live data')
    }),
  )

  it.effect('a recorded failure renders in the composer, decoded through the operation own error', () =>
    Effect.gen(function* () {
      const replay = yield* replayOf(yield* archiveOf('thread-error.notrereplay'))
      const run = yield* played(replay)
      assert.strictEqual(run.model.busy, false)
      // The recorded AgentLoopFailure's own message and hint: a value nothing decoded would draw the generic retry line.
      assert.strictEqual(run.model.error, 'The provider refused the request. — Check the provider account, then retry the turn.')
      assert.strictEqual(run.model.draft, '', 'the message was posted before the run failed, so it is no longer a draft')
      assert.deepStrictEqual(run.produced.at(-1), 'SendFailed')
    }),
  )
})
