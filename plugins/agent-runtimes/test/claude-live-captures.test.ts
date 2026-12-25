import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { claudeCodeProtocol } from '../src/protocols.ts'
import { SessionLines } from '../src/session-lines.ts'

/**
 * What the recorded `claude` 2.1.314 to 2.1.354 live sessions prove (fixtures/claude-live, plans/work/claude-runtime.md
 * S0). Each case reads one capture and states the behaviour the long-lived Claude runtime is built on; a newer CLI that
 * breaks one fails here once its capture is re-recorded with poc/claude-live-capture.
 */

const CaptureRecord = Schema.Struct({ t: Schema.Number, dir: Schema.String, data: Schema.Json })
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(CaptureRecord))

const SentUser = Schema.Struct({ type: Schema.Literal('user'), uuid: Schema.String, priority: Schema.optionalKey(Schema.String) })
const Lifecycle = Schema.Struct({ type: Schema.Literal('command_lifecycle'), command_uuid: Schema.String, state: Schema.String })
const Result = Schema.Struct({
  type: Schema.Literal('result'),
  subtype: Schema.String,
  stop_reason: Schema.NullOr(Schema.String),
  /** Absent on a wake turn's result: no message started it. */
  user_message_uuids: Schema.optionalKey(Schema.Array(Schema.String)),
})
const TaskNotification = Schema.Struct({
  type: Schema.Literal('system'),
  subtype: Schema.Literal('task_notification'),
  task_id: Schema.String,
  status: Schema.String,
})
const ControlResponse = Schema.Struct({
  type: Schema.Literal('control_response'),
  response: Schema.Struct({ request_id: Schema.String, response: Schema.Struct({ still_queued: Schema.optionalKey(Schema.Array(Schema.String)) }) }),
})
const TaskStarted = Schema.Struct({
  type: Schema.Literal('system'),
  subtype: Schema.Literal('task_started'),
  task_id: Schema.String,
  tool_use_id: Schema.String,
  spawn_depth: Schema.Number,
  parent_task_id: Schema.optionalKey(Schema.String),
})
const Keyed = Schema.Struct({ type: Schema.String, parent_tool_use_id: Schema.NullOr(Schema.String) })
const ControlCancel = Schema.Struct({ type: Schema.Literal('control_cancel_request'), request_id: Schema.String })
const Exit = Schema.Struct({ code: Schema.NullOr(Schema.Number) })

type Entry = { readonly at: number; readonly t: number; readonly dir: string; readonly data: typeof Schema.Json.Type }

const pick =
  <A>(decode: (data: typeof Schema.Json.Type) => Option.Option<A>, dir: string) =>
  (entries: ReadonlyArray<Entry>) =>
    entries.flatMap(entry => (entry.dir === dir ? Option.toArray(Option.map(decode(entry.data), value => ({ at: entry.at, t: entry.t, value }))) : []))
const sentUsers = pick(Schema.decodeUnknownOption(SentUser), 'stdin')
const lifecycles = pick(Schema.decodeUnknownOption(Lifecycle), 'stdout')
/** The uuids of the messages written to the CLI, in order: each one named, or the case fails here. */
const sent = (entries: ReadonlyArray<Entry>): ReadonlyArray<string> => sentUsers(entries).map(each => each.value.uuid)
const nth = (uuids: ReadonlyArray<string>, index: number) => {
  const uuid = uuids[index]
  assert.isDefined(uuid, `the capture wrote message ${index + 1}`)
  return uuid ?? ''
}
const results = pick(Schema.decodeUnknownOption(Result), 'stdout')
const notifications = pick(Schema.decodeUnknownOption(TaskNotification), 'stdout')
const controlResponses = pick(Schema.decodeUnknownOption(ControlResponse), 'stdout')
const cancels = pick(Schema.decodeUnknownOption(ControlCancel), 'stdout')
const processes = pick(
  Schema.decodeUnknownOption(
    Schema.Struct({ processes: Schema.String, alive: Schema.Array(Schema.Struct({ role: Schema.String, pid: Schema.Number, pgid: Schema.Number })) }),
  ),
  'note',
)
const ended = pick(Schema.decodeUnknownOption(Schema.Struct({ ended: Schema.String })), 'note')
const interrupts = pick(Schema.decodeUnknownOption(Schema.Struct({ request: Schema.Struct({ subtype: Schema.Literal('interrupt') }) })), 'stdin')
const stopRequests = pick(
  Schema.decodeUnknownOption(Schema.Struct({ request: Schema.Struct({ subtype: Schema.Literal('stop_task'), task_id: Schema.String }) })),
  'stdin',
)
const exits = pick(Schema.decodeUnknownOption(Exit), 'exit')
const tasksStarted = pick(Schema.decodeUnknownOption(TaskStarted), 'stdout')
const keyed = pick(Schema.decodeUnknownOption(Keyed), 'stdout')

const read = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(yield* path.fromFileUrl(new URL('./fixtures/claude-live/', import.meta.url)), `${name}.ndjson`)
    const text = yield* fs.readFileString(file)

    return text
      .split('\n')
      .filter(line => line !== '')
      .map((line, at): Entry => {
        const record = decodeRecord(line)
        return { at, t: record.t, dir: record.dir, data: record.data }
      })
  })

const states = (entries: ReadonlyArray<Entry>, uuid: string) =>
  lifecycles(entries).flatMap(each => (each.value.command_uuid === uuid ? [each.value.state] : []))

describe('recorded claude live sessions', () => {
  it.layer(NodeServices.layer)(it => {
    // plans/work/runtime-hardening.md R2: `notre doctor` compares the installed claude with the versions notrecode recorded,
    // so the list the protocol declares is exactly the versions these captures name in their first record.
    it.effect('the versions the claude-code protocol says it was recorded on are the versions of these captures', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* path.fromFileUrl(new URL('./fixtures/claude-live/', import.meta.url))
        const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.ndjson'))
        const versions = yield* Effect.forEach(names, name =>
          Effect.map(
            read(name.replace(/\.ndjson$/u, '')),
            entries =>
              Option.getOrThrowWith(
                Schema.decodeUnknownOption(Schema.Struct({ claude: Schema.String }))(entries[0]?.data),
                () => new Error(`${name} names no claude version in its first record`),
              ).claude,
          ),
        )
        assert.deepStrictEqual([...(claudeCodeProtocol.testedVersions ?? [])].sort(), [...new Set(versions)].sort())
      }),
    )

    it.effect('one process answers two messages in turn, each result naming its own uuid', () =>
      Effect.gen(function* () {
        const entries = yield* read('two-turns')
        const uuids = sent(entries)
        const first = nth(uuids, 0)
        const second = nth(uuids, 1)
        assert.deepStrictEqual(
          results(entries).map(each => each.value.user_message_uuids),
          [[first], [second]],
        )
        assert.deepStrictEqual(states(entries, first), ['queued', 'started', 'completed'])
        assert.strictEqual(entries.filter(entry => entry.dir === 'spawn').length, 1)
      }),
    )

    it.effect('priority next during a running tool joins the running turn: one result lists both uuids', () =>
      Effect.gen(function* () {
        const entries = yield* read('priority-next-during-running-tool')
        const uuids = sent(entries)
        const turn = nth(uuids, 0)
        const steer = nth(uuids, 1)
        assert.deepStrictEqual(
          results(entries).map(each => each.value.user_message_uuids),
          [[turn, steer]],
        )
      }),
    )

    // plans/work/runtime-hardening.md R9: recorded through `notre serve` with claudeSessions on, on the real subscription.
    it.effect('real-warm-steer: a plain steer during a real Bash tool joins that turn, three turns on one warm process', () =>
      Effect.gen(function* () {
        const entries = yield* read('real-warm-steer')
        const uuids = sent(entries)
        const [one, two, tool, steer] = [nth(uuids, 0), nth(uuids, 1), nth(uuids, 2), nth(uuids, 3)]
        assert.deepStrictEqual(
          sentUsers(entries).map(each => each.value.priority),
          [undefined, undefined, undefined, 'next'],
        )
        assert.deepStrictEqual(
          results(entries).map(each => each.value.user_message_uuids),
          [[one], [two], [tool, steer]],
        )
        assert.deepStrictEqual(states(entries, steer), ['queued', 'started', 'completed'])
        assert.strictEqual(entries.filter(entry => entry.dir === 'spawn').length, 1)
        assert.deepStrictEqual(
          exits(entries).map(each => each.value.code),
          [0],
        )
      }),
    )

    it.effect('priority later during a running tool waits for the turn and runs as its own turn', () =>
      Effect.gen(function* () {
        const entries = yield* read('priority-later-during-running-tool')
        const uuids = sent(entries)
        const turn = nth(uuids, 0)
        const steer = nth(uuids, 1)
        assert.deepStrictEqual(
          results(entries).map(each => each.value.user_message_uuids),
          [[turn], [steer]],
        )
      }),
    )

    it.effect('priority next with no tool barrier left becomes the next turn, not part of this one', () =>
      Effect.gen(function* () {
        const entries = yield* read('priority-next-during-final-request')
        const uuids = sent(entries)
        const turn = nth(uuids, 0)
        const steer = nth(uuids, 1)
        assert.deepStrictEqual(
          results(entries).map(each => each.value.user_message_uuids),
          [[turn], [steer]],
        )
      }),
    )

    it.effect('priority now does not stop a running tool: it waits for it, then cancels the turn and runs the steer', () =>
      Effect.gen(function* () {
        const entries = yield* read('priority-now-during-sleep')
        const uuids = sent(entries)
        const turn = nth(uuids, 0)
        const steer = nth(uuids, 1)
        const [cancelled, answered] = results(entries)
        assert.deepStrictEqual(cancelled?.value.user_message_uuids, [turn])
        assert.strictEqual(cancelled?.value.stop_reason, 'tool_use')
        assert.include(states(entries, turn), 'cancelled')
        assert.deepStrictEqual(answered?.value.user_message_uuids, [steer])
        // The tool's own completion comes before the cancelled result: `now` waited the whole tool out.
        const toolDone = notifications(entries)[0]
        assert.isDefined(toolDone)
        assert.isBelow(toolDone?.at ?? Number.POSITIVE_INFINITY, cancelled?.at ?? 0)
      }),
    )

    it.effect('an interrupt stops a running tool, keeps the process, and runs the messages still queued', () =>
      Effect.gen(function* () {
        const entries = yield* read('interrupt-with-queued-later')
        const uuids = sent(entries)
        const turn = nth(uuids, 0)
        const queued = nth(uuids, 1)
        assert.deepStrictEqual(controlResponses(entries)[0]?.value.response.response.still_queued, [queued])
        const [interrupted, next] = results(entries)
        assert.strictEqual(interrupted?.value.subtype, 'error_during_execution')
        assert.deepStrictEqual(interrupted?.value.user_message_uuids, [turn])
        assert.deepStrictEqual(next?.value.user_message_uuids, [queued])
        assert.isEmpty(notifications(entries), 'the interrupted tool never reported completion')
      }),
    )

    for (const name of ['interrupt-beside-background-commands-2.1.354', 'interrupt-step-ignores-signals-2.1.354'])
      it.effect(`${name}: an interrupt ends the running step's command and leaves every background command and the CLI`, () =>
        Effect.gen(function* () {
          const entries = yield* read(name)
          const looks = processes(entries).map(each => each.value)
          const roles = (when: string) => looks.find(look => look.processes === when)?.alive.map(each => each.role)
          const background = ['background-earlier', 'background-this-turn']
          const before = looks[0]?.alive ?? []
          assert.deepStrictEqual(
            before.map(each => each.role),
            ['cli', ...background, 'step'],
          )
          assert.strictEqual(new Set(before.map(each => each.pgid)).size, 4, 'each command is its own process group')
          assert.strictEqual(results(entries)[1]?.value.subtype, 'error_during_execution')
          assert.deepStrictEqual(roles('12 s after the interrupt'), ['cli', ...background])
          assert.deepStrictEqual(roles('after the follow-up'), ['cli', ...background])
          assert.deepStrictEqual(roles('after the CLI ended'), [], 'ending the CLI ends its background commands')
        }),
      )

    it.effect('an interrupted turn ends before a step that ignores the signal does: the CLI ends that command itself, later', () =>
      Effect.gen(function* () {
        const entries = yield* read('interrupt-step-ignores-signals-2.1.354')
        const pressed = interrupts(entries)[0]?.at ?? Infinity
        const result = results(entries)[1]?.at ?? Infinity
        const stepEnded = ended(entries).find(each => each.value.ended === 'step')?.at ?? -1
        assert.isBelow(pressed, result)
        assert.isBelow(result, stepEnded)
        assert.isBelow(stepEnded, results(entries)[2]?.at ?? -1, 'nobody but the CLI signalled it')
      }),
    )

    it.effect('a message withdrawn and written again as now, under its second name, starts before one that waited longer', () =>
      Effect.gen(function* () {
        const entries = yield* read('interrupt-with-second-first')
        const uuids = sent(entries)
        const [turn, older, taken] = [nth(uuids, 0), nth(uuids, 1), nth(uuids, 3)]
        assert.strictEqual(taken, SessionLines.takenNow(nth(uuids, 2)))
        assert.deepStrictEqual(
          results(entries).map(each => each.value.user_message_uuids),
          [[turn], [taken], [older]],
        )
        assert.strictEqual(results(entries)[0]?.value.subtype, 'error_during_execution', 'the command was stopped')
      }),
    )

    it.effect('a withdrawn message written again under its own name is dropped without a word', () =>
      Effect.gen(function* () {
        const entries = yield* read('interrupt-with-second-same-uuid')
        const uuids = sent(entries)
        const [turn, older] = [nth(uuids, 0), nth(uuids, 1)]
        assert.strictEqual(nth(uuids, 3), nth(uuids, 2))
        assert.deepStrictEqual(
          results(entries).map(each => each.value.user_message_uuids),
          [[turn], [older]],
        )
      }),
    )

    it.effect('an interrupt during a held permission ask cancels the ask and the same process answers the next message', () =>
      Effect.gen(function* () {
        const entries = yield* read('interrupt-held-permission')
        const uuids = sent(entries)
        const followUp = nth(uuids, 1)
        assert.lengthOf(cancels(entries), 1)
        const [interrupted, next] = results(entries)
        assert.strictEqual(interrupted?.value.subtype, 'error_during_execution')
        assert.deepStrictEqual(next?.value.user_message_uuids, [followUp])
        assert.lengthOf(
          entries.filter(entry => entry.dir === 'spawn'),
          1,
        )
      }),
    )

    it.effect('a uuid the session already answered is not run again after --resume', () =>
      Effect.gen(function* () {
        const entries = yield* read('resume-same-uuid')
        const uuids = sent(entries)
        const first = nth(uuids, 0)
        const repeated = nth(uuids, 1)
        const fresh = nth(uuids, 2)
        assert.strictEqual(repeated, first)
        assert.deepStrictEqual(
          results(entries).map(each => each.value.user_message_uuids),
          [[first], [fresh]],
        )
        assert.deepStrictEqual(states(entries, first), ['queued', 'started', 'completed', 'completed'])
      }),
    )

    for (const name of ['background-agent-late', 'real-background-agent', 'nested-agent'])
      it.effect(`${name}: a background agent finishing after the turn's result wakes a turn whose result names no message`, () =>
        Effect.gen(function* () {
          const entries = yield* read(name)
          const uuids = sent(entries)
          const launch = nth(uuids, 0)
          const [launched, wake] = results(entries)
          assert.deepStrictEqual(launched?.value.user_message_uuids, [launch])
          assert.isDefined(wake)
          assert.notProperty(wake?.value, 'user_message_uuids', 'no message started the wake turn')
          const late = notifications(entries).find(each => each.at > (launched?.at ?? 0))
          assert.isDefined(late)
          assert.isBelow(late?.at ?? Number.POSITIVE_INFINITY, wake?.at ?? 0)
        }),
      )

    const nestedCaptures = [
      {
        name: 'nested-agent',
        outer: { name: 'outer', task: 'OUTER-TASK: start one agent', model: null },
        inner: { name: 'inner', task: 'INNER-TASK: run `echo inner`', model: null },
      },
      {
        name: 'real-nested-agent',
        outer: { name: 'outer delegation to haiku', model: 'haiku' },
        inner: { name: 'inner', task: 'Run the shell command `echo inner` and report its output exactly.', model: null },
      },
    ]
    for (const capture of nestedCaptures) {
      it.effect(`${capture.name}: with --forward-subagent-text, a subagent’s own subagent streams under the inner Agent call`, () =>
        Effect.gen(function* () {
          const entries = yield* read(capture.name)
          assert.isTrue(
            entries.some(entry => entry.dir === 'spawn' && JSON.stringify(entry.data).includes('--forward-subagent-text')),
            'recorded with the flag that forwards depth 2',
          )
          const [outer, inner] = tasksStarted(entries).map(each => each.value)
          assert.deepInclude(outer ?? {}, { spawn_depth: 1 })
          assert.deepInclude(inner ?? {}, { spawn_depth: 2, parent_task_id: outer?.task_id })
          const underInner = keyed(entries).filter(each => each.value.parent_tool_use_id === inner?.tool_use_id)
          assert.deepStrictEqual([...new Set(underInner.map(each => each.value.type))].sort(), ['assistant', 'user'])
          // The inner Agent call itself is one of the outer subagent's lines, keyed by the outer call.
          const innerCall = keyed(entries).find(
            each => each.value.type === 'assistant' && JSON.stringify(entries[each.at]?.data).includes(`"id":"${inner?.tool_use_id}"`),
          )
          assert.strictEqual(innerCall?.value.parent_tool_use_id, outer?.tool_use_id)
        }),
      )

      it.effect(`${capture.name}: each Agent call posts a Started naming it, the inner one under the outer subagent`, () =>
        Effect.gen(function* () {
          const entries = yield* read(capture.name)
          const events = entries.flatMap(entry =>
            entry.dir === 'stdout' ? Option.getOrElse(claudeCodeProtocol.parseLine(JSON.stringify(entry.data)), () => []) : [],
          )
          const outer = events.find(event => event._tag === 'ToolCall' && event.tool === 'Agent')
          const outerId = outer?._tag === 'ToolCall' ? outer.callId : ''
          const inner = events.find(event => event._tag === 'Subagent' && event.parent === outerId && event.activity._tag === 'ToolCall')
          const innerId = inner?._tag === 'Subagent' && inner.activity._tag === 'ToolCall' ? inner.activity.callId : ''
          const startedOf = (callId: string) =>
            events.flatMap(event => (event._tag === 'Subagent' && event.parent === callId && event.activity._tag === 'Started' ? [event.activity] : []))
          assert.deepInclude(startedOf(outerId)[0] ?? {}, capture.outer)
          assert.deepInclude(startedOf(innerId)[0] ?? {}, capture.inner)
          assert.isTrue(
            events.some(event => event._tag === 'Subagent' && event.parent === innerId && event.activity._tag === 'ToolCall' && event.activity.tool === 'Bash'),
            "the inner subagent's own call is under the inner Agent call",
          )
        }),
      )
    }

    it.effect("real-nested-agent: each Agent call's answer is its subagent's report, without the CLI's hand-back frame", () =>
      Effect.gen(function* () {
        const entries = yield* read('real-nested-agent')
        const events = entries.flatMap(entry =>
          entry.dir === 'stdout' ? Option.getOrElse(claudeCodeProtocol.parseLine(JSON.stringify(entry.data)), () => []) : [],
        )
        // The call's own answer, not the task_notification's status line that comes before it.
        const outer = events.find(event => event._tag === 'ToolResult' && JSON.stringify(event.output).includes('"content"'))
        const inner = events.find(
          event => event._tag === 'Subagent' && event.activity._tag === 'ToolResult' && JSON.stringify(event.activity.output).includes('echo'),
        )
        assert.deepStrictEqual(outer?._tag === 'ToolResult' ? outer.output : null, { content: [{ type: 'text', text: 'inner' }] })
        assert.deepStrictEqual(inner?._tag === 'Subagent' && inner.activity._tag === 'ToolResult' ? inner.activity.output : null, {
          content: [{ type: 'text', text: 'The command `echo inner` printed exactly `inner`.' }],
        })
      }),
    )

    it.effect("real-background-agent: the subagent's start, steps and answer read apart from the agent's, under its Agent call", () =>
      Effect.gen(function* () {
        const entries = yield* read('real-background-agent')
        const events = entries.flatMap(entry =>
          entry.dir === 'stdout' ? Option.getOrElse(claudeCodeProtocol.parseLine(JSON.stringify(entry.data)), () => []) : [],
        )
        const agent = events.find(event => event._tag === 'ToolCall' && event.tool === 'Agent')
        const callId = agent?._tag === 'ToolCall' ? agent.callId : ''
        const own = events.flatMap(event => (event._tag === 'Subagent' && event.parent === callId ? [event.activity] : []))
        assert.deepStrictEqual(
          own.map(activity =>
            activity._tag === 'ToolCall' ? `call ${activity.tool}` : activity._tag === 'ToolResult' ? `result ${String(activity.isError)}` : activity._tag,
          ),
          // Its call starts it, then the CLI's `task_started` confirms it runs in the background.
          ['Started', 'Started', 'call Bash', 'result false', 'Text'],
        )
        assert.deepInclude(own[0] ?? {}, { _tag: 'Started', background: true, name: 'count' })
        assert.deepInclude(own[1] ?? {}, { _tag: 'Started', background: true })
        assert.isFalse(
          events.some(event => event._tag === 'ToolCall' && event.tool === 'Bash'),
          "the subagent's call is not one of the agent's rows",
        )
        const answer = events.find(event => event._tag === 'ToolResult' && event.callId === callId)
        assert.deepInclude(answer ?? {}, { output: { status: 'completed', summary: 'counted' }, isError: false })
      }),
    )

    it.effect('stop-one-task: a request to stop one background command ends that one, in a turn or between turns, and starts no turn', () =>
      Effect.gen(function* () {
        const entries = yield* read('stop-one-task-2.1.354')
        const seen = processes(entries).map(each => ({ at: each.at, name: each.value.processes, alive: each.value.alive.map(one => one.role).sort() }))
        assert.deepStrictEqual(
          seen.map(({ name, alive }) => [name, alive]),
          [
            ['before the first stop', ['cli', 'kept', 'step', 'stopped-idle', 'stopped-in-turn']],
            ['after the first stop', ['cli', 'kept', 'step', 'stopped-idle']],
            ['5 s after the second stop', ['cli', 'kept']],
            ['after the follow-up', ['cli', 'kept']],
          ],
        )
        const asked = stopRequests(entries)
        const ends = notifications(entries).filter(each => each.value.status === 'stopped')
        // Each stop is told by the task's own end line; the answer to the request alone says "success" for a task that is not there.
        assert.strictEqual(ends[0]?.value.task_id, asked[0]?.value.request.task_id)
        assert.strictEqual(ends[1]?.value.task_id, asked[1]?.value.request.task_id)
        const unknown = asked.find(each => each.value.request.task_id === 'no-such-task')
        assert.isTrue(
          entries.some(entry => entry.at > (unknown?.at ?? 0) && entry.dir === 'stdout' && JSON.stringify(entry.data).includes('"subtype":"success"')),
        )
        // The first stop leaves the turn alone, the second starts none.
        assert.isBelow(ends[0]?.at ?? 0, results(entries)[0]?.at ?? 0)
        const quiet = entries.filter(entry => entry.at > (asked[1]?.at ?? 0) && entry.at < (seen[2]?.at ?? 0))
        assert.isFalse(quiet.some(entry => entry.dir === 'model-request'))
      }),
    )

    it.effect('with stdin closed, the CLI stops its background agent 10 min after the last result; claude-code turns raise that ceiling', () =>
      Effect.gen(function* () {
        const entries = yield* read('background-agent-stdin-closed-long')
        const [launched] = results(entries)
        const [stopped] = notifications(entries)
        assert.strictEqual(stopped?.value.status, 'stopped')
        assert.approximately((stopped?.t ?? 0) - (launched?.t ?? 0), 600_000, 5_000)
        assert.isTrue(
          entries.some(entry => entry.dir === 'stderr' && JSON.stringify(entry.data).includes('CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS')),
          'the CLI names the variable that lifts the ceiling',
        )
        assert.isAbove(Number(claudeCodeProtocol.environment?.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS), 600_000)
      }),
    )

    it.effect('with stdin closed after the result, the CLI waits for its background agent before it exits', () =>
      Effect.gen(function* () {
        const entries = yield* read('background-agent-stdin-closed')
        const late = notifications(entries)[0]
        const [exit] = exits(entries)
        assert.isDefined(late)
        assert.strictEqual(exit?.value.code, 0)
        assert.isBelow(late?.at ?? Number.POSITIVE_INFINITY, exit?.at ?? 0)
        assert.lengthOf(results(entries), 2)
      }),
    )
  })
})
