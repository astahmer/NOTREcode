import { type RunSummary, RunStates } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import type { PlacementFacts } from '@notrecode/threads/facts'
import { ThreadSections } from '@notrecode/threads/thread-sections'
import { Option } from 'effect'
import type { ChildStatus, TurnChild } from './contracts.ts'

type ChildRun = Pick<RunSummary, 'kind' | 'state' | 'createdAt' | 'updatedAt' | 'pendingWait'>
type Placed = Pick<PlacementFacts, 'state' | 'waitingOn' | 'inLine' | 'wake' | 'backgroundJobs' | 'waitReason' | 'startedAt' | 'endedAt'>

interface Reading {
  readonly state: TurnChild['state']
  /** What it waits for while it is live but nothing of it works; absent while it works or once it ended. */
  readonly waitingOn?: string
  /** Its wait ends without anyone doing something: a timer, its place in line, its quota or a background job. */
  readonly resumesItself?: boolean
  /** Since when it works, or waits; absent once it ended and when no turn of it says. */
  readonly since?: number
  readonly finishedAt: number | null
  /** The delegated turn went well and a later one failed: `runs.retry` on the delegated run would do nothing. */
  readonly laterFailed: boolean
}

/** A run that waits and names no reason: said as unknown, never guessed. */
const unknownWait = 'Its run gives no reason'

/** What a parked child waits for: its run's own label first, then the person, a free slot, its armed wake, what its thread's run says (its background jobs by name). */
const waitWords = (input: { readonly run: ChildRun | undefined; readonly placed: Placed | undefined; readonly now: number }): string => {
  const label = input.run?.state === 'waiting' ? input.run.pendingWait?.reason?.label : undefined
  if (label !== undefined) return label
  const placed = input.placed
  if (placed === undefined) return unknownWait
  if (placed.waitingOn === 'quota') return 'Its quota to reset'
  if (placed.waitingOn !== '') return `Your answer: ${placed.waitingOn}`
  if (placed.inLine) return 'Its turn in line'
  if (placed.wake?.dead !== undefined) return `${placed.wake.on} (${placed.wake.dead})`
  if (placed.wake !== null) return placed.wake.at === null ? placed.wake.on : `Wakes ${TextKit.until({ now: input.now, at: placed.wake.at })}`
  if (placed.waitReason !== '') return placed.waitReason
  return placed.backgroundJobs > 0 ? TextKit.plural({ count: placed.backgroundJobs, one: 'background job' }) : unknownWait
}

/**
 * Whether a wake that is set is known to end this wait at a time (orchestrator, 2026-12-24). A background job, a place in line,
 * or a wake with no time (a message, a landing) may never come through: such a row only says that it waits.
 */
const resumesItself = (input: { readonly run: ChildRun | undefined; readonly placed: Placed | undefined }): boolean => {
  const placed = input.placed
  if (placed === undefined || (input.run?.state === 'waiting' && input.run.pendingWait?.reason?.label !== undefined)) return false
  if (placed.inLine || (placed.waitingOn !== '' && placed.waitingOn !== 'quota')) return false
  return placed.wake !== null && placed.wake.at !== null
}

/** The start of the present state: a working child's turn began then, a waiting one's last turn ended then. */
const sinceOf = (input: { readonly waits: boolean; readonly run: ChildRun | undefined; readonly placed: Placed | undefined }): number | undefined => {
  const { run, placed } = input
  if (!input.waits) return placed?.startedAt ?? run?.createdAt
  // A turn that waits itself has not ended: its run was last written when it began to wait.
  return placed?.endedAt ?? (run?.state === 'waiting' ? run.updatedAt : undefined) ?? placed?.startedAt ?? undefined
}

/**
 * A subagent's state is its thread's current one (`threads.placementFacts`, what the counts and the thread rows read), not
 * the outcome of the turn it was first delegated with: a message, a wake or a trigger starts a newer turn on the same
 * thread (owner 2026-12-23: a child working again read finished). The delegated run speaks only while it still goes, for
 * its outcome once the thread is idle, and for a thread the facts do not hold (archived). A child its batch has not started
 * yet has no run either, and its thread's facts say it waits (`thread-facts.ts`); one whose batch is over and has no run is gone.
 */
const childState = (input: { readonly run: Option.Option<ChildRun>; readonly placed: Placed | undefined; readonly now: number }): Reading => {
  const run = Option.getOrUndefined(input.run)
  const placed = input.placed
  const runLive = run !== undefined && !RunStates.isTerminal(run.state)
  const threadLive = placed !== undefined && (placed.state === 'working' || placed.state === 'waiting')
  if (runLive || threadLive) {
    const waits = threadLive ? placed.state === 'waiting' : run?.state === 'waiting'
    const since = sinceOf({ waits, run, placed })

    return {
      state: 'running',
      ...(waits ? { waitingOn: waitWords({ run, placed, now: input.now }), resumesItself: resumesItself({ run, placed }) } : {}),
      ...(since === undefined ? {} : { since }),
      finishedAt: null,
      laterFailed: false,
    }
  }
  const outcome = run === undefined ? 'failed' : run.state === 'completed' ? 'finished' : 'failed'
  // Only a turn is superseded by a later turn: a workflow's or a swarm task's run holds its own turns.
  const later = run !== undefined && placed !== undefined && ThreadSections.isTurnKind(run.kind) && (placed.startedAt ?? 0) > run.createdAt
  const state = later ? (placed.state === 'failed' ? 'failed' : 'finished') : outcome

  return {
    state,
    finishedAt: run === undefined ? null : Math.max(run.updatedAt, later ? (placed.endedAt ?? 0) : 0),
    laterFailed: later && state === 'failed',
  }
}

/** One word for a reading: `waiting` is live with nothing of it working, and a child nothing was read of has failed. */
const currentOf = (reading: Reading | undefined): ChildStatus['current'] => {
  if (reading === undefined) return 'failed'
  if (reading.state !== 'running') return reading.state

  return reading.waitingOn === undefined ? 'working' : 'waiting'
}

/** Whether a finished child's kept row still holds: its thread is idle (or gone) and nothing ended on it since. */
const settledSince = (input: { readonly finishedAt: number | null; readonly placed: Placed | undefined }): boolean =>
  input.placed === undefined || (input.placed.state === 'idle' && (input.placed.endedAt ?? 0) <= (input.finishedAt ?? 0))

export class ChildState {
  static readonly of = childState
  static readonly current = currentOf
  static readonly settledSince = settledSince
}
