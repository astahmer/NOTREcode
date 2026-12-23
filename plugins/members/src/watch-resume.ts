import { processState } from '@notrecode/kernel/process-state'
import { Schema } from 'effect'
import type { Snapshot } from './policy.ts'

/** How many subjects' sent threads are kept: past it the one unheard of for longest lists again on its next reconnect. */
const subjectsLimit = 128

/**
 * Where a filtered `threads.watch` stands: the place in the thread history it filters, and the access it was filtered
 * under. The history holds what changed in the threads, never who may read them, so a place read under another access is
 * no place to resume from.
 */
const FilteredPlace = Schema.fromJsonString(Schema.Struct({ access: Schema.Int, at: Schema.String }))

/**
 * What lets a caller the members filter applies to resume its thread watch: which access rules stand, as a number that
 * moves with every change of them, and which threads each subject was sent. Both live in this process, like the thread
 * history a cursor points into: after a restart the history answers `Gone` and the watch lists again.
 */
export class WatchResumes {
  private rules: { readonly text: string; readonly access: number } | undefined
  private readonly sent = new Map<string, Set<string>>()

  static readonly decode = Schema.decodeUnknownOption(FilteredPlace)
  static readonly encode = Schema.encodeSync(FilteredPlace)

  /** The number of the access `snapshot` describes. Compared by content, so a change another process made counts too. */
  accessOf(snapshot: Snapshot): number {
    const text = JSON.stringify({ ...snapshot, threads: [...snapshot.threads] })
    if (this.rules?.text !== text) this.rules = { text, access: (this.rules?.access ?? 0) + 1 }
    return this.rules.access
  }

  /** Whether what this subject was sent is still known here. */
  knows(subject: string): boolean {
    return this.sent.has(subject)
  }

  /** The ids of the threads this subject was sent, by any list or watch: the set is live and grows in place. */
  sentTo(subject: string): Set<string> {
    const ids = this.sent.get(subject) ?? new Set<string>()
    // Set again at the end, so the first key is the subject unheard of for longest.
    this.sent.delete(subject)
    this.sent.set(subject, ids)
    if (this.sent.size > subjectsLimit) {
      const oldest = this.sent.keys().next()
      if (oldest.done !== true) this.sent.delete(oldest.value)
    }

    return ids
  }
}

/** One per access state, so per database: a plugin reload restarts every watch, and each must find what it was sent. */
const resumes = processState({ key: '@notrecode/members/watch-resume#resumes', make: () => new WeakMap<WeakKey, WatchResumes>() })

export const watchResumesOf = (state: WeakKey): WatchResumes => {
  const found = resumes.get(state) ?? new WatchResumes()
  resumes.set(state, found)

  return found
}
