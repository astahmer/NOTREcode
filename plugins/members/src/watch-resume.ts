import { processState } from '@notrecode/kernel/process-state'
import { Effect, Schema } from 'effect'
import type { Snapshot } from './policy.ts'

/**
 * How many subjects with no open watch keep what they were sent: past it the one unheard of for longest lists again on
 * its next reconnect. A subject with an open watch is never forgotten: that watch takes back what its lists gave.
 */
const subjectsLimit = 128

/**
 * Where a filtered `threads.watch` stands: the place in the thread history it filters, and the access it was filtered
 * under. The history holds what changed in the threads, never who may read them, so a place read under another access is
 * no place to resume from. `held` names the record of what the caller was sent: once that is forgotten, a new record
 * lacks the rows from before it, so its place is none to resume from either.
 */
const FilteredPlace = Schema.fromJsonString(Schema.Struct({ access: Schema.Int, held: Schema.Int, at: Schema.String }))

/** The threads one subject was sent, by any of its lists and watches. Live: every open watch of the subject reads it. */
class SentThreads {
  private readonly times = new Map<string, number>()
  private count = 0
  /** How many watches of this subject are open. */
  watches = 0
  readonly id: number

  constructor(id: number) {
    this.id = id
  }

  give(thread: string): void {
    this.count += 1
    this.times.set(thread, this.count)
  }

  /** Which giving of this thread was the last: a watch that took it back at an earlier one has it to take back again. */
  lastGiven(thread: string): number | undefined {
    return this.times.get(thread)
  }

  /** Every thread given, with its last giving. */
  all(): ReadonlyArray<readonly [thread: string, given: number]> {
    return [...this.times]
  }
}

/**
 * What lets a caller the members filter applies to resume its thread watch: which access rules stand, as a number that
 * moves with every change of them, and which threads each subject was sent. Both live in this process, like the thread
 * history a cursor points into: after a restart the history answers `Gone` and the watch lists again.
 */
export class WatchResumes {
  private rules: { readonly text: string; readonly access: number } | undefined
  private readonly sent = new Map<string, SentThreads>()
  private records = 0

  static readonly decode = Schema.decodeUnknownOption(FilteredPlace)
  static readonly encode = Schema.encodeSync(FilteredPlace)

  /** The number of the access `snapshot` describes. Compared by content, so a change another process made counts too. */
  accessOf(snapshot: Snapshot): number {
    const text = JSON.stringify({ ...snapshot, threads: [...snapshot.threads] })
    if (this.rules?.text !== text) this.rules = { text, access: (this.rules?.access ?? 0) + 1 }
    return this.rules.access
  }

  /** What this subject was sent, by any list or watch: a new, empty record when none is kept. */
  sentTo(subject: string): SentThreads {
    const known = this.sent.get(subject)
    if (known === undefined) this.records += 1
    const record = known ?? new SentThreads(this.records)
    // Set again at the end, so the first key is the subject unheard of for longest.
    this.sent.delete(subject)
    this.sent.set(subject, record)
    this.forget()

    return record
  }

  /** The same record, kept for as long as the watch whose scope this runs in is open. */
  watchedBy(subject: string) {
    return Effect.acquireRelease(
      Effect.sync(() => {
        const record = this.sentTo(subject)
        record.watches += 1
        return record
      }),
      record =>
        Effect.sync(() => {
          record.watches -= 1
          this.forget()
        }),
    )
  }

  private forget(): void {
    const unwatched = [...this.sent].filter(([, record]) => record.watches === 0)
    for (const [subject] of unwatched.slice(0, Math.max(0, unwatched.length - subjectsLimit))) this.sent.delete(subject)
  }
}

/** One per access state, so per database: a plugin reload restarts every watch, and each must find what it was sent. */
const resumes = processState({ key: '@notrecode/members/watch-resume#resumes', make: () => new WeakMap<WeakKey, WatchResumes>() })

export const watchResumesOf = (state: WeakKey): WatchResumes => {
  const found = resumes.get(state) ?? new WatchResumes()
  resumes.set(state, found)

  return found
}
