import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { BackgroundRuns } from '../src/contributions/run-kinds.ts'
import { makeTracker } from '../src/process.ts'
import { SessionLines } from '../src/session-lines.ts'

/**
 * When a warm Claude Code turn settles, line by line: the lines are the recorded CLI's (fixtures/claude-live, claude
 * 2.1.314 and 2.1.332), read the way a new server reads them again from the keeper's spool.
 */

const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ dir: Schema.String, data: Schema.Json })))

/** The lines one recorded CLI printed, as its keeper spools them. */
const printed = (capture: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = yield* path.fromFileUrl(new URL(`./fixtures/claude-live/${capture}.ndjson`, import.meta.url))
    const text = yield* fs.readFileString(file)
    const records = yield* Effect.forEach(
      text.split('\n').filter(line => line.trim() !== ''),
      line => decodeRecord(line),
    )

    return records.filter(record => record.dir === 'stdout').map(record => JSON.stringify(record.data))
  })

/** The messages a line answers: none unless it is a result that names them. */
const answers = (line: string) => {
  const read = Option.getOrUndefined(SessionLines.decode(line))
  return read?.type === 'result' ? (read.user_message_uuids ?? []) : []
}
const completes = (line: string, uuid: string) => {
  const read = Option.getOrUndefined(SessionLines.decode(line))
  return read?.type === 'command_lifecycle' && read.command_uuid === uuid && read.state === 'completed'
}

const lifecycle = (uuid: string, state: string) => JSON.stringify({ type: 'command_lifecycle', command_uuid: uuid, state })
const result = (...uuids: ReadonlyArray<string>) => JSON.stringify({ type: 'result', subtype: 'success', user_message_uuids: uuids })
const answer = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'still writing' }] } })

/** Replays lines into the tracker of a resumed turn: the line that settled it, and what it wrote to the CLI again. */
const replay = (uuids: ReadonlyArray<string>, lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const tracker = yield* makeTracker(uuids, false)
    const written: Array<string> = []
    tracker.continueHeld(uuid => Effect.sync(() => void written.push(uuid)))
    const settled = yield* Effect.forEach(lines, tracker.observe)

    return { settledAt: settled.indexOf(true), written, held: tracker.held() }
  })

describe('the warm session tracker', () => {
  // Owner 2026-12-24: "Its background work still runs" said nothing, though the CLI had named the job.
  it.effect('names the background jobs that still run, by the words the CLI gave them', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker(['m1'], false)
      const task = (subtype: string, task_id: string, description?: string) => JSON.stringify({ type: 'system', subtype, task_id, description })
      yield* Effect.forEach(
        [task('task_started', 'a', 'Run the unit tests'), task('task_started', 'b', 'Build the site'), task('task_started', 'c')],
        tracker.observe,
      )
      assert.deepStrictEqual(
        [tracker.running(), tracker.runningNames()],
        [
          ['a', 'b', 'c'],
          ['Run the unit tests', 'Build the site'],
        ],
      )
      yield* tracker.observe(task('task_notification', 'a'))
      // The list the CLI prints after a change holds the ids alone: the names stay.
      yield* tracker.observe(JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b' }] }))
      assert.deepStrictEqual(tracker.runningNames(), ['Build the site'])
    }),
  )

  it('a wait on background jobs names the first and counts the others', () => {
    assert.strictEqual(BackgroundRuns.label({ tasks: 3, names: ['  ', 'Run the\n unit tests', 'Build'] }), 'Run the unit tests and 2 more background jobs')
    assert.strictEqual(BackgroundRuns.label({ tasks: 1, names: ['Build'] }), 'Build')
    assert.strictEqual(BackgroundRuns.label({ tasks: 2 }), '2 background jobs')
  })

  it.effect('started then completed is not an answer: the turn waits for the result that names its message', () =>
    Effect.gen(function* () {
      const replayed = yield* replay(['m1'], [lifecycle('m1', 'started'), lifecycle('m1', 'completed')])
      assert.deepStrictEqual(replayed, { settledAt: -1, written: [], held: [] })
    }),
  )

  it.effect('started, completed, then the result settles on the result, once', () =>
    Effect.gen(function* () {
      const replayed = yield* replay(['m1'], [lifecycle('m1', 'started'), lifecycle('m1', 'completed'), result('m1')])
      assert.deepStrictEqual(replayed, { settledAt: 2, written: [], held: [] })
    }),
  )

  it.effect('completed while the answer still streams neither settles the turn nor writes to the CLI again', () =>
    Effect.gen(function* () {
      const replayed = yield* replay(['m1'], [lifecycle('m1', 'started'), answer, lifecycle('m1', 'completed'), answer, answer, result('m1')])
      assert.deepStrictEqual(replayed, { settledAt: 5, written: [], held: [] })
    }),
  )

  it.effect('a recorded steer completes before its result: replayed, it settles on the result that names it', () =>
    Effect.gen(function* () {
      const lines = yield* printed('real-warm-steer')
      const steer = 'ff1628ff-d3f3-41a8-9bca-dce313a095a1'
      const answered = lines.findIndex(line => answers(line).includes(steer))
      const completed = lines.findIndex(line => completes(line, steer))
      assert.isTrue(completed >= 0 && completed < answered, 'the CLI completed the steer before its result')
      const replayed = yield* replay([steer], lines)
      assert.deepStrictEqual(replayed, { settledAt: answered, written: [], held: [] })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a recorded turn read again from its first line settles on its own result', () =>
    Effect.gen(function* () {
      const lines = yield* printed('two-turns')
      const first = lines.findIndex(line => answers(line).length > 0)
      assert.isAtLeast(first, 0, 'the capture holds an answered turn')
      const replayed = yield* replay(answers(lines[first] ?? ''), lines)
      assert.deepStrictEqual(replayed, { settledAt: first, written: [], held: [] })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a message taken now is answered under its second name: the turn settles on it and names it by its own', () =>
    Effect.gen(function* () {
      const lines = yield* printed('interrupt-with-second-first')
      const answered = lines.flatMap((line, index) => answers(line).map(uuid => ({ uuid, index })))
      const [turn, pressed, older] = answered
      assert.lengthOf(answered, 3)
      assert.isTrue(
        answered.every(each => each.uuid.charAt(14) === '4'),
        'every message reads under the thread’s own id',
      )
      const replayed = yield* replay([turn?.uuid ?? '', older?.uuid ?? '', pressed?.uuid ?? ''], lines)
      assert.deepStrictEqual(replayed, { settledAt: older?.index ?? -1, written: [], held: [] })
      assert.deepStrictEqual(SessionLines.withdrawn(lines), [], 'the CLI got it again')
      const ack = lines.findIndex(line => line.includes('"cancelled":true'))
      assert.deepStrictEqual(SessionLines.withdrawn(lines.slice(0, ack + 1)), [pressed?.uuid ?? ''], 'a server that ended here left it in no queue')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake turn leaves when the CLI starts the message of another turn', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([], true)
      assert.deepStrictEqual(yield* Effect.forEach([answer, lifecycle('other', 'queued'), lifecycle('other', 'started')], tracker.observe), [
        false,
        false,
        true,
      ])
      assert.isTrue(tracker.foreign())
    }),
  )

  it.effect('a wake turn that starts behind an answered message of another turn reads on to the report', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([], true)
      tracker.catchUp(true)
      for (const line of [lifecycle('other', 'started'), answer, result('other')]) assert.isFalse(yield* tracker.observe(line))
      tracker.catchUp(false)
      assert.isFalse(yield* tracker.observe(lifecycle('other', 'completed')))
      assert.isFalse(tracker.foreign())
      assert.isTrue(yield* tracker.observe(JSON.stringify({ type: 'result', subtype: 'success' })), 'the result of the CLI’s own turn')
    }),
  )

  it.effect('a wake turn that starts behind a message still being answered leaves once it read what was printed', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([], true)
      tracker.catchUp(true)
      assert.isFalse(yield* tracker.observe(lifecycle('other', 'started')))
      tracker.catchUp(false)
      assert.isTrue(yield* tracker.observe(answer))
      assert.isTrue(tracker.foreign())
    }),
  )

  it.effect('a wake turn a message joined does not leave when the CLI starts that message, only once it is answered', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([], true)
      const steer = Option.getOrThrow(yield* tracker.reserve)
      yield* steer.expect('mine')
      assert.isFalse(yield* tracker.observe(lifecycle('mine', 'started')))
      assert.isFalse(tracker.foreign())
      assert.isFalse(yield* tracker.observe(lifecycle('other', 'started')), 'its own message still waits')
      assert.isTrue(yield* tracker.observe(result('mine')))
    }),
  )
})
