import { Scrub, type ReplayManifest, type ReplayRecord, replayFormatVersion, startCapture } from '@notrecode/replay'
import type { ReplayLimitExceeded, ReplayWriteFailed } from '@notrecode/replay'
import { Effect, Schema } from 'effect'

/**
 * The synthetic recordings the web replay pilot is tested with (`replay-player.test.ts`, `replay-transport.test.ts`).
 *
 * Each fixture is a real `.notrereplay` v1 archive, written by the same `startCapture` a browsing session would use, and
 * checked in under `fixtures/replay/`: the tests read those bytes, so the format, the canonical NDJSON and the digest are
 * exercised instead of a hand-built object. `test/replay-fixtures.test.ts` fails when a checked-in file no longer matches
 * the session described here, which is the drift guard for a fixture nobody should hand-edit.
 *
 * The session is the thread view's own traffic, in the order its code produces it: the open-time `agents.list`, the two
 * Subscriptions it starts (`messages.watch`, `agent.events`), the open-time `runs.list` read, then a person typing and
 * sending, which posts the message and starts the turn. `witness` records name the Messages the view generated.
 */

const threadId = 't1'

/** Every record the same 1 ms apart, so a player's virtual clock has a forward schedule to advance through. */
const at = (index: number) => ({ seq: index, offsetNanos: index * 1_000_000 })

const manifest = (): ReplayManifest => ({
  kind: 'manifest',
  formatVersion: replayFormatVersion,
  recordVersion: 1,
  producer: { name: 'NOTREcode web replay fixture', revision: 'fixture' },
  surface: 'web',
  idScheme: 'seeded',
  seed: 7,
  wallOriginMillis: 1_700_000_000_000,
  monotonicOriginNanos: 0,
  capturePolicy: { version: 1, projectors: [] },
})

const participant = { id: 'replay', kind: 'human', installation: null } as const

const userMessage = {
  id: 'm1',
  thread: threadId,
  seq: 1,
  parts: [{ _tag: 'Text', text: 'Hello there' }],
  author: participant,
  onBehalfOf: null,
  correlationId: 'c1',
  at: 1_700_000_000_100,
} as const

const agentMessage = {
  id: 'm2',
  thread: threadId,
  seq: 2,
  parts: [{ _tag: 'Text', text: 'Hi there' }],
  author: { id: 'agent:default', kind: 'agent', installation: null },
  onBehalfOf: null,
  correlationId: 'c2',
  at: 1_700_000_000_900,
} as const

const agentInfo = {
  id: 'default',
  description: 'The default agent',
  model: 'scripted/test',
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit',
  maxSteps: 6,
  isDefault: true,
} as const

/** The thread view's opening traffic: context, both Subscriptions, and the last run. */
const opening = (): ReadonlyArray<ReplayRecord> => [
  { kind: 'call', ...at(0), source: 'operation', call: 'call:1', operation: 'agents.list', input: {} },
  { kind: 'result', ...at(1), source: 'operation', call: 'call:1', output: [agentInfo] },
  { kind: 'call', ...at(2), source: 'operation', call: 'stream:1', operation: 'messages.watch', input: { thread: threadId } },
  { kind: 'call', ...at(3), source: 'operation', call: 'stream:2', operation: 'agent.events', input: { threadId } },
  { kind: 'call', ...at(4), source: 'operation', call: 'call:2', operation: 'runs.list', input: { threadId, limit: 1 } },
  { kind: 'result', ...at(5), source: 'operation', call: 'call:2', output: [] },
  { kind: 'witness', ...at(6), source: 'operation', message: 'ReceivedContext' },
  { kind: 'witness', ...at(7), source: 'operation', message: 'ReceivedLastRun' },
  { kind: 'witness', ...at(8), source: 'operation', message: 'ReceivedMessages' },
  { kind: 'item', ...at(9), source: 'operation', call: 'stream:1', item: { _tag: 'Snapshot', thread: threadId, messages: [userMessage], cursor: 1 } },
]

/**
 * One `agent.events` item: the event, and the bus offset it was published at — the resume cursor a client keeps. The two
 * streams of a thread carry two cursors (`messages.watch` counts messages, `agent.events` counts bus records), so each
 * one ascends on its own and neither can be compared with the other.
 */
const delivery = (cursor: number, event: typeof Schema.Json.Type) => ({ _tag: 'Delivery' as const, cursor, event })

/** What one person's turn records: typing, sending, the run, and the stream items the view renders. */
const turn = (): ReadonlyArray<ReplayRecord> => [
  { kind: 'ui-input', ...at(10), source: 'ui', input: { _tag: 'UpdatedDraft', value: 'Hello there' } },
  { kind: 'ui-input', ...at(11), source: 'ui', input: { _tag: 'Submitted' } },
  {
    kind: 'call',
    ...at(12),
    source: 'operation',
    call: 'call:3',
    operation: 'messages.send',
    input: { thread: threadId, parts: [{ _tag: 'Text', text: 'Hello there' }] },
  },
  { kind: 'result', ...at(13), source: 'operation', call: 'call:3', output: userMessage },
  { kind: 'call', ...at(14), source: 'operation', call: 'call:4', operation: 'agent.run', input: { threadId } },
  { kind: 'result', ...at(15), source: 'operation', call: 'call:4', output: { runId: 'run-1', started: true, state: 'running' } },
  { kind: 'witness', ...at(16), source: 'operation', message: 'StartedRun' },
  // The live preview of the step, then the posted answer: both streams deliver interleaved, each on its own call.
  { kind: 'item', ...at(17), source: 'operation', call: 'stream:2', item: delivery(1, { _tag: 'StepStarted', runId: 'run-1', threadId, step: 0 }) },
  { kind: 'witness', ...at(18), source: 'operation', message: 'ReceivedAgentEvent' },
  { kind: 'item', ...at(19), source: 'operation', call: 'stream:1', item: { _tag: 'Delta', message: agentMessage, cursor: 2 } },
  { kind: 'witness', ...at(20), source: 'operation', message: 'ReceivedMessages' },
  {
    kind: 'item',
    ...at(21),
    source: 'operation',
    call: 'stream:2',
    item: delivery(2, { _tag: 'TextDelta', runId: 'run-1', threadId, step: 0, delta: 'Hi ' }),
  },
  { kind: 'witness', ...at(22), source: 'operation', message: 'ReceivedAgentEvent' },
  {
    kind: 'item',
    ...at(23),
    source: 'operation',
    call: 'stream:2',
    item: delivery(3, { _tag: 'TextDelta', runId: 'run-1', threadId, step: 0, delta: 'there' }),
  },
  { kind: 'witness', ...at(24), source: 'operation', message: 'ReceivedAgentEvent' },
  {
    kind: 'item',
    ...at(25),
    source: 'operation',
    call: 'stream:2',
    item: delivery(4, { _tag: 'TurnFinished', runId: 'run-1', threadId, step: 0, stopReason: 'stop' }),
  },
  { kind: 'witness', ...at(26), source: 'operation', message: 'ReceivedAgentEvent' },
  // A shell render boundary: the pilot does not play frames, so the player must report it rather than claim it.
  { kind: 'render', ...at(27), source: 'ui', frame: 1 },
]

/**
 * The same opening, with the turn failing: `agent.run` fails with the operation's own error, which the page renders in
 * the composer. A recording that holds a failure proves a replay shows it instead of dropping the call.
 */
const failure = (): ReadonlyArray<ReplayRecord> => [
  ...opening().slice(0, 10),
  { kind: 'ui-input', ...at(10), source: 'ui', input: { _tag: 'UpdatedDraft', value: 'Hello there' } },
  { kind: 'ui-input', ...at(11), source: 'ui', input: { _tag: 'Submitted' } },
  {
    kind: 'call',
    ...at(12),
    source: 'operation',
    call: 'call:3',
    operation: 'messages.send',
    input: { thread: threadId, parts: [{ _tag: 'Text', text: 'Hello there' }] },
  },
  { kind: 'result', ...at(13), source: 'operation', call: 'call:3', output: userMessage },
  { kind: 'call', ...at(14), source: 'operation', call: 'call:4', operation: 'agent.run', input: { threadId } },
  {
    kind: 'fail',
    ...at(15),
    source: 'operation',
    call: 'call:4',
    error: { _tag: 'AgentLoopFailure', message: 'The provider refused the request.', hint: 'Check the provider account, then retry the turn.' },
  },
  { kind: 'witness', ...at(16), source: 'operation', message: 'SendFailed' },
]

/** Writes one fixture through the real capture writer, so its footer and digest are the ones a session would produce. */
const archiveOf = (records: ReadonlyArray<ReplayRecord>): Effect.Effect<string, ReplayLimitExceeded | ReplayWriteFailed> =>
  Effect.gen(function* () {
    const capture = yield* startCapture({ manifest: manifest(), projectors: Scrub.projectors([]) })
    for (const record of records) yield* capture.write(record)
    const outcome = yield* capture.finish({ durationMillis: 30 })
    if (outcome.kind !== 'written') return yield* Effect.fail(outcome.error)

    return outcome.bytes
  })

/** The checked-in `fixtures/replay/thread-turn.notrereplay`: a whole turn, both streams delivering. */
export const threadTurnArchive = archiveOf([...opening(), ...turn()])

/** The checked-in `fixtures/replay/thread-error.notrereplay`: the turn's `agent.run` fails with its own error. */
export const threadErrorArchive = archiveOf(failure())
