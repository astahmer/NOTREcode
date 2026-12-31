import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { HeldRun, RunState, RunTimeline, RunStates, RunWaits, WaitReason } from '@notrecode/runs/contracts'
import { RunStateIcons } from '../state-icons.ts'
import { Schema } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The Runs screen (V20, the TUI half of the web's Runs panel): every run `runs.list` holds, newest first, what each one
 * waits on, and Enter on a row reading `runs.timeline` — the journaled steps oldest first, with the reason a failure
 * carries. `p` pauses a running run and `u` resumes a paused one, `x` pressed twice cancels one.
 *
 * Approving is not here: a decision belongs on the approval card the thread shows, the one surface a person answers from,
 * so a run waiting for an approval names that on its row instead of offering a key that would answer it blind.
 *
 * A screen reads once and re-reads after each action: the TUI's screen contract has no subscription seam, so the live
 * `runs.watch` stays where a view can follow it and this screen shows the state `runs.list` answered when it last loaded.
 * The wording is the CLI's own (`notre runs list`, `notre runs timeline`), so a person reads the same sentences on both.
 */

/** The fields a row reads: `runs.list` answers the whole run, and this screen shows the ones a list is read for. */
const Run = Schema.Struct({
  runId: Schema.String,
  kind: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  state: RunState,
  reason: Schema.NullOr(Schema.String),
  pendingApproval: Schema.NullOr(Schema.Struct({ key: Schema.String, reason: Schema.String })),
  pendingWait: Schema.NullOr(
    Schema.Struct({
      key: Schema.String,
      kind: Schema.Literals(['timer', 'event', 'child']),
      until: Schema.NullOr(Schema.Number),
      event: Schema.NullOr(Schema.String),
      reason: Schema.optionalKey(WaitReason),
    }),
  ),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  held: Schema.optionalKey(HeldRun),
})

/** What a row's keys read: which run it is, the state the row answered with, and the thread whose card decides a wait. */
const RowKey = Schema.Struct({ runId: Schema.String, state: Schema.String, threadId: Schema.NullOr(Schema.String) })

/** The states nothing drives any more: a settled run takes no pause, no resume and no cancel. */

/** The row a fresh installation lists instead of an empty screen names no run, so no key can act on it. */
const NOTHING_RECORDED = 'nothing has run here yet: a message in a thread starts a turn, and that turn opens a run (runs.list prints the same rows)'

/** The same minute-precision stamp every screen prints, in UTC so a frame is the same on every machine. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** The first line of a reason: a row has one line, and the timeline below shows the rest. */
const firstLine = (text: string): string => text.split('\n')[0] ?? text

const short = (id: string) => id.slice(0, 8)

const keyOf = (row: ScreenRow) => {
  if (row.key === 'nothing-recorded') throw new Error(NOTHING_RECORDED)
  return ScreenSpecs.decode(RowKey, row.data)
}

/**
 * What a waiting or parked run waits for, in the panel's own words: the approval a person answers on the card, the timer
 * whose deadline is journaled, the event someone signals, or the child run that wakes its parent.
 */
const waitingFor = (run: Schema.Schema.Type<typeof Run>): string | undefined => {
  if (run.pendingApproval !== null) return `Waiting for approval: ${firstLine(run.pendingApproval.reason)}`
  if (run.held !== undefined) return run.held.needsYou ? `${run.held.why} Run: ${run.held.command}` : run.held.why
  if (run.pendingWait === null) return undefined
  const { kind, until, event, reason } = run.pendingWait
  if (reason !== undefined) return RunWaits.line({ reason, until, now: WallClock.currentTimeMillis() })
  if (kind === 'child') return `Waiting for child run ${event ?? ''}`
  if (kind === 'event') return `Waiting for event ${event ?? ''}${until === null ? '' : ` until ${moment(until)}`}`
  return `Waiting for timer until ${moment(until ?? run.updatedAt)}`
}

/** What the run is doing instead of finishing, or why it stopped: the one sentence a row leads with. */
const doing = (run: Schema.Schema.Type<typeof Run>): string => waitingFor(run) ?? (run.reason === null ? '' : firstLine(run.reason))

/** The ids and the stamp a person copies out of the row, after the sentence that says what the run is doing. */
const facts = (run: Schema.Schema.Type<typeof Run>): string =>
  [short(run.runId), run.threadId === null ? 'no thread' : `thread ${short(run.threadId)}`, `since ${moment(run.createdAt)}`].join(' · ')

/** One row per run, in the order `runs.list` answered (most recently updated first), or the row that names a first run. */
const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const runs = ScreenSpecs.decode(Schema.Array(Run), output)
  if (runs.length === 0)
    return [{ key: 'nothing-recorded', label: '○ no runs recorded', detail: NOTHING_RECORDED, data: { runId: '', state: '', threadId: null } }]
  return runs.map(run => {
    const sentence = doing(run)
    return {
      key: run.runId,
      label: `${RunStateIcons.icon(run.held === undefined ? run.state : 'waiting')} ${run.kind} · ${run.held === undefined ? run.state : run.held.needsYou ? 'waits for you' : 'waiting'}`,
      detail: sentence === '' ? facts(run) : `${sentence} · ${facts(run)}`,
      data: { runId: run.runId, state: run.state, threadId: run.threadId },
    }
  })
}

/**
 * One run's timeline as `runs.timeline` answers it: the run's own state and duration, then every journaled step oldest
 * first with the offset it started at, and the failures apart — each run of consecutive failures of one step for one
 * reason, with the reason a person needs to fix it.
 */
const timelineText = (output: Schema.Json): string => {
  const timeline = ScreenSpecs.decode(RunTimeline, output)
  const { run } = timeline
  const head = `run ${run.runId} · ${run.kind} · ${run.state}${run.reason === null ? '' : `: ${firstLine(run.reason)}`} · ${timeline.duration}`
  const entries = timeline.entries.map(entry => {
    const duration = entry.duration === null ? '' : ` · ${entry.duration}`
    const attempts = entry.attempts > 1 ? ` · ×${entry.attempts}` : ''
    const detail = entry.detail === null ? '' : ` · ${firstLine(entry.detail)}`
    const child = entry.childRunId === null ? '' : ` · → ${entry.childRunId}`
    return `${entry.offset.padStart(8)}  ${entry.kind} ${entry.name} · ${entry.status}${duration}${attempts}${detail}${child}`
  })
  const failures =
    timeline.failures.length === 0
      ? []
      : ['', ...timeline.failures.map(group => `✗ ${group.tool} failed ${group.count}× (${group.kind})${group.reason === null ? '' : `: ${group.reason}`}`)]
  return [head, ...(entries.length === 0 ? ['nothing journaled yet.'] : entries), ...failures].join('\n')
}

/** Why this row takes no pause, in the words of the next thing to press or read: never a dead end. */
const pauseInput = (row: ScreenRow): Schema.Json => {
  const key = keyOf(row)
  if (key.state === 'paused') throw new Error('that run is paused already: press u to resume it from its journal, or x twice to stop it')
  if (RunStates.isTerminal(key.state))
    throw new Error(`that run already settled as ${key.state}: nothing pauses it now; Enter shows what it did, and a new message starts the next run`)
  if (key.state === 'waiting' || key.state === 'waitingApproval')
    throw new Error(`that run waits on ${waitingWord(key.state)}: nothing pauses it while it waits; ${nextStep(key)}`)
  return { runId: key.runId }
}

/** Why this row takes no resume: only a paused run continues from its journal. */
const resumeInput = (row: ScreenRow): Schema.Json => {
  const key = keyOf(row)
  if (key.state === 'paused') return { runId: key.runId }
  if (RunStates.isTerminal(key.state)) throw new Error(`that run settled as ${key.state}: nothing continues it, and Enter shows what it did`)
  if (key.state === 'waiting' || key.state === 'waitingApproval')
    throw new Error(`that run is ${key.state}, not paused: nothing resumes it before it wakes; ${nextStep(key)}`)
  throw new Error(`that run is ${key.state}, not paused: u resumes a paused run, and p pauses this one first`)
}

/** Why this row takes no cancel: a settled run already stopped, and nothing of it is still running. */
const cancelInput = (row: ScreenRow): Schema.Json => {
  const key = keyOf(row)
  if (RunStates.isTerminal(key.state)) throw new Error(`that run settled as ${key.state} already: nothing of it is still running; Enter shows its timeline`)
  return { runId: key.runId }
}

const waitingWord = (state: 'waiting' | 'waitingApproval') => (state === 'waitingApproval' ? 'an approval someone answers on the card' : 'a timer or an event')

/**
 * The one step a waiting run takes, shared by `p` and `u`: an approval is decided on the card in the run's thread, a
 * waiting run nobody answers is stopped by pressing `x` twice, and Enter reads what it did so far. Neither key may name
 * the other, because both refuse a waiting run.
 */
const nextStep = (key: Schema.Schema.Type<typeof RowKey>): string => {
  if (key.state !== 'waitingApproval') return 'press x twice to stop it, and Enter shows its timeline'
  const card = key.threadId === null ? 'answer the approval card in its thread' : `answer the approval card in thread ${short(key.threadId)}`
  return `${card}, or press x twice to stop it`
}

/** Every run of this installation: Enter reads its timeline, p and u pause and resume, x twice cancels. */
const runsScreen: ScreenSpec = {
  id: 'runs',
  title: 'Runs',
  slash: 'runs',
  load: { operation: 'runs.list', input: () => ({ limit: 50 }) },
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === 'runs.list'),
  rows,
  actions: [
    {
      key: 'return',
      label: 'Open trace',
      operation: 'runs.timeline',
      input: row => ({ runId: keyOf(row).runId }),
      confirm: false,
      after: 'result',
      format: timelineText,
    },
    {
      key: 'p',
      label: 'Pause',
      operation: 'runs.pause',
      input: pauseInput,
      confirm: false,
      after: 'reload',
    },
    {
      key: 'u',
      label: 'Resume',
      operation: 'runs.resume',
      input: resumeInput,
      confirm: false,
      after: 'reload',
    },
    {
      key: 'x',
      label: 'Stop',
      operation: 'runs.cancel',
      input: cancelInput,
      confirm: true,
      after: 'reload',
    },
  ],
}

export default runsScreen
