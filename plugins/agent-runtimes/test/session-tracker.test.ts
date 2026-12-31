import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { BackgroundRuns } from '../src/contributions/run-kinds.ts'
import { makeTracker } from '../src/process.ts'
import { SessionLines } from '../src/session-lines.ts'
import { SessionReadings } from '../src/session-reading.ts'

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

const m = (digit: number, version = 4) => `${String(digit).repeat(8)}-0000-${String(version)}000-8000-000000000000`
const abortedResult = (...uuids: ReadonlyArray<string>) =>
  JSON.stringify({ type: 'result', subtype: 'error_during_execution', terminal_reason: 'aborted_tools', user_message_uuids: uuids })
const controlAnswer = (request_id: string, response: Schema.Json) =>
  JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response } })

describe('a completed batch whose result names only its first 64 messages', () => {
  const ids = Array.from({ length: 73 }, (_, index) => String(index))
  const finalResult = JSON.stringify({ type: 'result', terminal_reason: 'completed', user_message_uuids: ids.slice(0, 64) })
  const batch = [
    ...ids.map(id => lifecycle(id, 'started')),
    ...ids.slice(1).map(id => lifecycle(id, 'completed')),
    answer,
    finalResult,
    lifecycle('0', 'completed'),
    controlAnswer('stop', { still_queued: [] }),
  ]
  it.effect('settles live on the result', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker(ids, false)
      assert.strictEqual((yield* Effect.forEach(batch, tracker.observe)).indexOf(true), batch.length - 3)
    }),
  )
  it.effect('a stop during the batch settles at its result and leaves no unanswered message', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker(ids, false)
      yield* Effect.forEach(batch.slice(0, -3), tracker.observe)
      assert.isDefined(tracker.stop(() => 'stop'))
      assert.isTrue(yield* tracker.observe(finalResult))
      assert.deepStrictEqual(tracker.unanswered(), [])
    }),
  )
  it.effect('a later steer and a running background task survive the batch', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([...ids, 'later'], false)
      yield* tracker.observe(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'job' }))
      assert.isFalse((yield* Effect.forEach(batch, tracker.observe)).includes(true))
      assert.deepStrictEqual(tracker.unanswered(), ['later'])
      assert.deepStrictEqual(tracker.running(), ['job'])
    }),
  )
  it.effect('settles from acknowledged lines after restart without posting again', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* replay(ids, batch), { settledAt: batch.length - 3, written: [], held: [] })
    }),
  )
})

describe('a turn whose agent reported its result', () => {
  const partial = (...uuids: ReadonlyArray<string>) => JSON.stringify({ type: 'result', terminal_reason: 'completed', user_message_uuids: uuids })
  it.effect('closes with 82 messages sent and 64 named, and not while a later one has yet to start', () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 82 }, (_, index) => m(index + 1))
      const joined = ids.slice(1)
      const lines = [
        ...ids.map(id => lifecycle(id, 'started')),
        ...joined.map(id => lifecycle(id, 'completed')),
        answer,
        partial(...ids.slice(0, 64)),
        lifecycle(m(1), 'completed'),
      ]
      assert.deepStrictEqual(yield* replay(ids, lines), { settledAt: lines.length - 2, written: [], held: [] })
      const tracker = yield* makeTracker([...ids, m(83)], false)
      assert.isFalse((yield* Effect.forEach(lines, tracker.observe)).includes(true))
      assert.deepStrictEqual(tracker.unanswered(), [m(83)])
      assert.isTrue((yield* Effect.forEach([lifecycle(m(83), 'started'), answer, partial(m(83))], tracker.observe)).at(-1))
    }),
  )
  it.effect('closes when the result leaves out a message the CLI completed, however many it names', () =>
    Effect.gen(function* () {
      const lines = [lifecycle(m(1), 'started'), lifecycle(m(2), 'started'), lifecycle(m(2), 'completed'), answer, partial(m(1))]
      assert.deepStrictEqual(yield* replay([m(1), m(2)], lines), { settledAt: 4, written: [], held: [] })
    }),
  )
  it.effect('closes when the CLI completes the message it left out only after the result', () =>
    Effect.gen(function* () {
      const lines = [lifecycle(m(1), 'started'), lifecycle(m(2), 'started'), answer, partial(m(1)), lifecycle(m(1), 'completed'), lifecycle(m(2), 'completed')]
      assert.deepStrictEqual(yield* replay([m(1), m(2)], lines), { settledAt: 5, written: [], held: [] })
    }),
  )
  it.effect('goes on when a message starts after the result: only its own result ends the turn', () =>
    Effect.gen(function* () {
      const lines = [lifecycle(m(1), 'started'), answer, partial(m(1)), lifecycle(m(2), 'started'), lifecycle(m(2), 'completed'), answer, partial(m(2))]
      assert.deepStrictEqual(yield* replay([m(1), m(2)], lines), { settledAt: 6, written: [], held: [] })
    }),
  )
  it.effect('closes on a Stop the idle CLI answers, whatever its result left out', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([m(1), m(2)], false)
      const read = yield* Effect.forEach([lifecycle(m(1), 'started'), lifecycle(m(2), 'started'), answer, result(m(1))], tracker.observe)
      assert.isFalse(read.includes(true))
      assert.deepStrictEqual(
        tracker.stop(() => 'stop'),
        { requestId: 'stop', asks: [] },
      )
      assert.isTrue(yield* tracker.observe(controlAnswer('stop', { still_queued: [] })))
      assert.deepStrictEqual(tracker.unanswered(), [])
    }),
  )
  it.effect('a Stop answered while the CLI starts the next message waits for the end of that one', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([m(1), m(2)], false)
      yield* Effect.forEach([lifecycle(m(1), 'started'), answer, result(m(1)), lifecycle(m(2), 'started')], tracker.observe)
      assert.isDefined(tracker.stop(() => 'stop'))
      assert.isFalse(yield* tracker.observe(controlAnswer('stop', { still_queued: [] })))
      assert.isTrue(yield* tracker.observe(abortedResult(m(2))))
    }),
  )
  it.effect('a message that joins at the end is waited for, and one that comes later is refused, so it starts the next turn', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([m(1), m(2)], false)
      yield* Effect.forEach([lifecycle(m(1), 'started'), lifecycle(m(2), 'started'), lifecycle(m(2), 'completed'), answer], tracker.observe)
      yield* Option.getOrThrow(yield* tracker.reserve).expect(m(3))
      assert.isFalse(yield* tracker.observe(partial(m(1))))
      assert.deepStrictEqual(tracker.unanswered(), [m(3)])
      assert.isFalse(yield* tracker.observe(lifecycle(m(3), 'started')))
      assert.isTrue(yield* tracker.observe(partial(m(3))))
      assert.isTrue(Option.isNone(yield* tracker.reserve))
    }),
  )
})

describe('a turn a person stops', () => {
  it.effect('settles on the interrupted result, and the message the CLI did not read is given back', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([m(1)], false)
      yield* tracker.observe(lifecycle(m(1), 'started'))
      yield* Option.getOrThrow(yield* tracker.reserve).expect(m(2))
      yield* tracker.keepLine(m(2), 'the line written for it')
      let id = 0
      const stop = tracker.stop(() => `r${String(++id)}`)
      assert.deepStrictEqual(stop, { requestId: 'r1', asks: [{ requestId: 'r2', uuid: m(2) }] })
      assert.isUndefined(
        tracker.stop(() => 'again'),
        'a second press asks nothing',
      )
      const settled = yield* Effect.forEach(
        [controlAnswer('r2', { cancelled: true, message_uuid: m(2) }), controlAnswer('r1', { still_queued: [] }), abortedResult(m(1))],
        tracker.observe,
      )
      assert.deepStrictEqual({ settled, back: tracker.givenBack() }, { settled: [false, false, true], back: [m(2)] })
    }),
  )

  it.effect('settles on the message given back, when the CLI says so only after the interrupted result', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([m(1)], false)
      yield* tracker.observe(lifecycle(m(1), 'started'))
      yield* tracker.observe(answer)
      yield* Option.getOrThrow(yield* tracker.reserve).expect(m(2))
      yield* tracker.keepLine(m(2), 'the line written for it')
      let id = 0
      tracker.stop(() => `r${String(++id)}`)
      const settled = yield* Effect.forEach(
        [controlAnswer('r1', { still_queued: [m(2)] }), abortedResult(m(1)), controlAnswer('r2', { cancelled: true, message_uuid: m(2) })],
        tracker.observe,
      )
      assert.deepStrictEqual({ settled, back: tracker.givenBack() }, { settled: [false, false, true], back: [m(2)] })
    }),
  )

  it.effect('a message posted after the press is never waited for', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([m(1)], false)
      yield* tracker.observe(lifecycle(m(1), 'started'))
      const steer = Option.getOrThrow(yield* tracker.reserve)
      tracker.stop(() => 'r1')
      yield* steer.expect(m(3))
      assert.deepStrictEqual(tracker.givenBack(), [m(3)])
      assert.isTrue(yield* tracker.observe(abortedResult(m(1))))
    }),
  )

  it.effect('a turn that settled already is not interrupted', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([m(1)], false)
      assert.isTrue(yield* tracker.observe(result(m(1))))
      assert.isUndefined(tracker.stop(() => 'r1'))
    }),
  )

  it.effect('the background commands keep the names the CLI gave them', () =>
    Effect.gen(function* () {
      const tracker = yield* makeTracker([m(1)], false)
      const lines = yield* printed('interrupt-beside-background-commands-2.1.354')
      const changed = lines.filter(line => line.includes('"background_tasks_changed"'))
      yield* tracker.observe(changed[1] ?? '')
      assert.strictEqual(tracker.runningTasks().length, 2)
      assert.isTrue(tracker.runningTasks().every(task => task.command && task.name !== 'a background task'))
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('what a turn sends again after a Stop', () => {
  const back = controlAnswer('r', { cancelled: true, message_uuid: m(2) })
  /** What a turn that sends `uuids` does after a session printed `texts`. */
  const after = (texts: ReadonlyArray<string>, uuids: ReadonlyArray<string>) => {
    const resends = SessionReadings.resends(uuids)
    const lines = texts.map((text, index) => ({ seq: index + 1, text }))
    for (const line of lines) resends.see(line, Option.getOrUndefined(SessionLines.decode(line.text)))
    const first = lines.findIndex(line => SessionLines.uuidsNamed(line.text).some(uuid => uuids.includes(uuid)))
    const own = first < 0 ? [] : lines.slice(first)
    const { reading, renamed, over } = resends.settle({
      tasks: [],
      own,
      taken: new Set(own.flatMap(line => SessionLines.uuidsNamed(line.text))),
      acked: 0,
    })

    return { again: [...renamed], over, own: reading.own.map(line => line.seq), taken: [...reading.taken] }
  }

  it('sends a message the CLI gave back, and leaves out the one that was stopped', () => {
    assert.deepStrictEqual(after([lifecycle(m(1), 'started'), lifecycle(m(2), 'queued'), back, abortedResult(m(1))], [m(1), m(2)]), {
      again: [[m(2), m(2, 8)]],
      over: [m(1)],
      own: [],
      taken: [],
    })
  })

  it('leaves the stopped message out beside a new one, and sends it again when it is all there is to ask', () => {
    const lines = [lifecycle(m(1), 'started'), abortedResult(m(1))]
    assert.deepStrictEqual(after(lines, [m(1), m(3)]), { again: [], over: [m(1)], own: [], taken: [] })
    assert.deepStrictEqual(after(lines, [m(1)]), { again: [[m(1), m(1, 8)]], over: [], own: [], taken: [] })
  })

  it('keeps waiting for a message the CLI still has or answered', () => {
    assert.deepStrictEqual(after([lifecycle(m(1), 'queued')], [m(1)]), { again: [], over: [], own: [1], taken: [m(1)] })
    assert.deepStrictEqual(after([result(m(1))], [m(1)]), { again: [], over: [], own: [1], taken: [m(1)] })
  })

  it('starts at the message it still waits for, not at the stopped one before it', () => {
    const lines = [lifecycle(m(1), 'started'), abortedResult(m(1)), lifecycle(m(3), 'queued')]
    assert.deepStrictEqual(after(lines, [m(1), m(3)]), { again: [], over: [m(1)], own: [3], taken: [m(3)] })
  })

  it('gives each message a name the CLI did not read yet, and knows it again under that name', () => {
    const twice = [lifecycle(m(1), 'started'), abortedResult(m(1)), lifecycle(m(1, 8), 'started'), abortedResult(m(1, 8))]
    assert.deepStrictEqual(after(twice, [m(1)]).again, [[m(1), m(1, 7)]])
    assert.deepStrictEqual(SessionLines.uuidsNamed(result(m(1, 7))), [m(1)])
  })
})

describe('the warm session tracker', () => {
  // Owner 2026-12-24: "Its background work still runs" said nothing, though the CLI had named the job.
  it.effect('knows the file with the output of a job that still runs, in the turn that started it and in a later one', () =>
    Effect.gen(function* () {
      const started = (task_id: string) => JSON.stringify({ type: 'system', subtype: 'task_started', task_id })
      const answered = (content: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call', content }] } })
      const lines = [
        ...['asked', 'moved', 'late', 'silent', 'over'].map(started),
        answered('Command running in background with ID: asked. Output is being written to: /tmp/a b/asked.output. You will be notified when it completes.'),
        answered('half the lines\nCommand was manually backgrounded by user with ID: moved. Output is being written to: /tmp/moved.output.'),
        answered(
          'Command was moved to the background (ID: late) so that a message that arrived while it was running can reach you; it was not interrupted. Output is being written to: /tmp/late.output. Wait for it.',
        ),
        answered('Command running in background with ID: silent.'),
        answered('Command running in background with ID: over. Output is being written to: /tmp/over.output.'),
        JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'over' }),
      ]
      const files = { asked: '/tmp/a b/asked.output', moved: '/tmp/moved.output', late: '/tmp/late.output' }
      const first = yield* makeTracker(['m1'], false)
      yield* Effect.forEach(lines, first.observe)
      assert.deepStrictEqual(first.runningOutputs(), files)
      const later = yield* makeTracker(['m2'], false)
      later.seed(lines.flatMap(line => Option.toArray(SessionLines.decode(line))))
      assert.deepStrictEqual(later.runningOutputs(), files)
    }),
  )

  // Thread 189f962d, 2026-12-26: a job of the session's next CLI, at a line an earlier one had also reached, found the
  // earlier run already ended, so nothing waited and the thread read as finished while the job ran on.
  it('names the wait of each CLI of a session apart at the same line, and one an earlier build started as it did', () => {
    const first = { keeperId: 'session-1', cli: 41, after: 1158 }
    const second = { keeperId: 'session-1', cli: 42, after: 1158 }
    assert.notStrictEqual(BackgroundRuns.runIdOf(second), BackgroundRuns.runIdOf(first))
    assert.notStrictEqual(BackgroundRuns.eventOf(second), BackgroundRuns.eventOf(first))
    const earlier = { keeperId: 'session-1', after: 1158 }
    assert.deepStrictEqual([BackgroundRuns.runIdOf(earlier), BackgroundRuns.eventOf(earlier)], ['background-session-1-1158', 'agent.background:session-1:1158'])
  })

  // Thread 189f962d, 2026-12-26: a job of the session's next CLI, at a line an earlier one had also reached, found the
  // earlier run already ended, so nothing waited and the thread read as finished while the job ran on.
  it('names the wait of each CLI of a session apart at the same line, and one an earlier build started as it did', () => {
    const first = { keeperId: 'session-1', cli: 41, after: 1158 }
    const second = { keeperId: 'session-1', cli: 42, after: 1158 }
    assert.notStrictEqual(BackgroundRuns.runIdOf(second), BackgroundRuns.runIdOf(first))
    assert.notStrictEqual(BackgroundRuns.eventOf(second), BackgroundRuns.eventOf(first))
    const earlier = { keeperId: 'session-1', after: 1158 }
    assert.deepStrictEqual([BackgroundRuns.runIdOf(earlier), BackgroundRuns.eventOf(earlier)], ['background-session-1-1158', 'agent.background:session-1:1158'])
  })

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
    assert.strictEqual(BackgroundRuns.label({ tasks: 3, names: ['  ', 'Run the\n unit tests', 'Build'] }), 'Run the unit tests and 2 more background commands')
    assert.strictEqual(BackgroundRuns.label({ tasks: 1, names: ['Build'] }), 'Build')
    assert.strictEqual(BackgroundRuns.label({ tasks: 2 }), '2 background commands')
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
