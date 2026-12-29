import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { RunError } from './contracts.ts'

/**
 * One ready backlog item, as the pool may see it: who made it, and the ask behind it. The ask is the one stamped on the
 * item when a person's thread made it, or the still-open ask of the thread it links — the caller reads the workstream and
 * passes a name only for an ask that is open, so an item whose ask closed behind it passes `null` here.
 */
export const PoolItem = Schema.Struct({
  id: Schema.String,
  createdBy: Schema.Literals(['human', 'agent', 'service']).annotate({
    description: 'Who created the item: a person, an agent of this board, or an imported or tracker-synced service.',
  }),
  ask: Schema.NullOr(Schema.String).annotate({
    description: 'The ask this item carries, or the open ask of the thread it links; null when nothing a person asked for is behind it.',
  }),
  waiting: Schema.Boolean.annotate({
    description:
      'Held back by an earlier failed start, inside `runs.pool.retryAfter` or past `runs.pool.maxFailures`: it starts nothing and is left alone until a person starts it by hand.',
  }),
})
export type PoolItem = typeof PoolItem.Type

/** Why nothing started, or `none` when something does: the one word every surface shows beside the count. */
const PoolIdle = Schema.Literals(['none', 'off', 'paused', 'disk', 'atMinimum', 'atMaximum', 'load', 'loadUnknown', 'emptyQueue', 'blocked'])
type PoolIdle = typeof PoolIdle.Type

export const PoolInput = Schema.Struct({
  trigger: Schema.Literals(['minimum', 'request']).annotate({
    description:
      'Why the pool acts: `minimum` starts work no person asked for in this press, so only what a person authorized starts; `request` is a call somebody made, so any item this board may start, made by a person or an agent, starts.',
  }),
  minimum: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: 'How many turns the pool keeps working; 0 turns the minimum off, and nothing starts on its own.',
  }),
  maximum: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: 'The most turns that may hold a place; null leaves this call without a ceiling.',
  }),
  occupied: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: 'Places taken: every turn holding a slot, a parked one included, plus the turns in line and the starts in flight. What the maximum stops.',
  }),
  working: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description:
      'Turns that work right now: state running with no pending wait and no pending approval, the caller’s excluded threads left out. What the minimum keeps up.',
  }),
  queued: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: 'Turns already in line for a slot. They cover the minimum alongside working turns.',
  }),
  cap: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The most one call may start.' }),
  load: Schema.NullOr(Schema.Number).annotate({ description: 'The host 1-minute load, or null when it could not be read.' }),
  loadBelow: Schema.NullOr(Schema.Number).annotate({
    description: 'Load at or above which nothing starts; null leaves this call without a load gate.',
  }),
  paused: Schema.Boolean.annotate({ description: 'A person paused the pool: nothing starts on its own while true.' }),
  diskFreeBytes: Schema.NullOr(Schema.Number).annotate({ description: 'Free space on the installation home’s volume; null when it could not be read.' }),
  lowDiskBytes: Schema.NullOr(Schema.Number).annotate({
    description: 'Free space under which nothing starts; null leaves this call without a disk gate.',
  }),
  items: Schema.Array(PoolItem).annotate({ description: 'The ready queue, in the order it should be started.' }),
})
export type PoolInput = typeof PoolInput.Type

export interface PoolPlan {
  /**
   * The ids to start, in the order they were given. Never a count: a number over the filtered queue says nothing about
   * which items are the first N of the caller's own list, and a caller that sliced its list started one nobody asked for.
   */
  readonly start: ReadonlyArray<string>
  readonly idle: PoolIdle
  /** The reason line: the same decision in words a person reads on the count, in the popover and on the run row. */
  readonly words: string
}

/** What a person asked for: an item a person made, or one an ask stands behind — its own, or its thread's still open one. */
const askedFor = (item: PoolItem) => item.createdBy === 'human' || item.ask !== null

/** What this board may start at all, asked or not: never an imported or tracker-synced item. */
const onBoard = (item: PoolItem) => item.createdBy !== 'service'

/** Whole gigabytes, as a person reads a disk figure (`9 GB free`): the exact bytes are in the answer, not in the line. */
const gigabytes = (bytes: number) => Math.round(bytes / 1_000_000_000)

/**
 * The pool's one decision: how many ready items to start so the working turns stay between a minimum and a maximum, and
 * the reason line when none start. Read-only and pure — the caller reads the counts, the guards, the load and the queue,
 * and starts what this answers.
 *
 * A count that could not be read stops everything and says so: an unknown load is no gate to pass, and a maximum nobody
 * could count is no ceiling to stand under. The minimum only starts what a person asked for; a call somebody made starts
 * any item this board may start.
 */
export const planPool = (input: PoolInput): PoolPlan => {
  // An item whose start failed inside the window, or one that failed too often, takes no place and no count: the queue is
  // read again for it once the wait is over or a person starts it by hand.
  const startable = input.items.filter(item => !item.waiting && (input.trigger === 'minimum' ? onBoard(item) && askedFor(item) : onBoard(item)))
  const gap = input.minimum - (input.working + input.queued)
  const line = input.queued === 0 ? '' : `, ${input.queued} in line`
  const band = `${input.working} working${line}, minimum ${input.minimum}${input.maximum === null ? '' : `, maximum ${input.maximum}`}`
  if (input.trigger === 'minimum' && input.minimum <= 0) return { start: [], idle: 'off', words: 'Minimum is off: nothing starts on its own.' }
  // The guards a person can see and work on, before the arithmetic: a paused pool and a full disk both start nothing, and
  // each says which one it was. Account room and a day's spend are routing's and `budgets`' own refusals, not the pool's.
  if (input.paused) return { start: [], idle: 'paused', words: 'Automatic starts are paused.' }
  if (input.lowDiskBytes !== null && input.diskFreeBytes !== null && input.diskFreeBytes < input.lowDiskBytes)
    return {
      start: [],
      idle: 'disk',
      words: `${gigabytes(input.diskFreeBytes)} GB free of the ${gigabytes(input.lowDiskBytes)} GB required. Free up disk space to start work.`,
    }
  if (input.loadBelow !== null && input.load === null) return { start: [], idle: 'loadUnknown', words: 'The host load could not be read, so nothing starts.' }
  if (input.loadBelow !== null && input.load !== null && input.load >= input.loadBelow)
    return { start: [], idle: 'load', words: `Host load ${input.load} is at or above ${input.loadBelow}: nothing starts.` }
  if (input.maximum !== null && input.occupied >= input.maximum)
    return {
      start: [],
      idle: 'atMaximum',
      words:
        input.queued > 0
          ? `All places are taken (${band}).`
          : input.occupied === 1
            ? 'All places are taken.'
            : `${input.occupied} of ${input.maximum} places are taken: nothing starts.`,
    }
  if (gap <= 0) return { start: [], idle: 'atMinimum', words: `${band}: nothing to start.` }
  if (startable.length === 0) {
    // An item this board may start but no person asked for waits on somebody, and says so; one this board may never start
    // (an imported or tracker-synced item) is not waiting on a person at all. An item held back by a failed start waits on
    // that failure, which is said apart from it.
    const askable = input.items.filter(item => onBoard(item) && !askedFor(item) && !item.waiting).length
    const held = input.items.filter(item => item.waiting && onBoard(item)).length
    const parts = [
      ...(askable > 0
        ? [
            askable === 1
              ? 'One backlog task needs a manual start because nobody requested it.'
              : `${askable} backlog tasks need a manual start because nobody requested them.`,
          ]
        : []),
      ...(held > 0
        ? [held === 1 ? 'One backlog task failed to start. Try starting it manually.' : `${held} backlog tasks failed to start. Try starting them manually.`]
        : []),
    ]

    return parts.length > 0
      ? { start: [], idle: 'blocked', words: parts.join(' ') }
      : { start: [], idle: 'emptyQueue', words: 'Nothing in the backlog is ready to start.' }
  }

  // The places left under the maximum are the third cap: the minimum may ask for more than the band can hold, and a
  // start that took them would bring `occupied` past the ceiling every other surface enforces.
  const places = input.maximum === null ? startable.length : Math.max(0, input.maximum - input.occupied)
  const start = startable.slice(0, Math.max(0, Math.min(gap, places, input.cap)))

  const what = input.trigger === 'minimum' ? 'requested' : 'ready'

  return {
    start: start.map(item => item.id),
    idle: 'none',
    words: `Starting ${start.length} of ${startable.length} ${what} ${startable.length === 1 ? 'task' : 'tasks'} (${band}).`,
  }
}

/**
 * The pool in one read-only operation: counts, limits, load and queue in; how many to start, the reason word and the
 * reason line out. `delegation.fill` reads the counts and the queue, then starts what this answers, so the arithmetic and
 * its words live in one place and every surface reads the same decision.
 */
export const runsPool = defineOperation({
  id: 'runs.pool',
  kind: 'query',
  description:
    'The pool’s one decision, read-only: which ready items to start, by id and in the order they were given, so the working turns stay between a minimum and a maximum — never past the places the maximum leaves — with the reason word and line when none start. Nothing is started or written. A count that could not be read starts nothing and says so. The minimum starts only what a person asked for; a call somebody made starts any item this board may start.',
  input: PoolInput,
  output: Schema.Struct({ start: Schema.Array(Schema.String), idle: PoolIdle, words: Schema.String }),
  error: RunError,
})
