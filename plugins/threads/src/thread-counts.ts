import type { Thread } from './contracts.ts'
import type { ThreadCounts as Counts, ThreadFacts } from './facts-contracts.ts'
import { maxActiveSubagents, ThreadSections } from './thread-sections.ts'

/** Another holder of threads the list draws beside its own: a paired server, or what other installations share. */
interface Holder {
  readonly name: string
  readonly counts: Counts
}

/**
 * This server's counts and the ones of other holders, as one list's. What works, stands in line and waits is not summed:
 * the status bar says this server's, so the list says the same number and names the others beside it (`elsewhere`).
 */
const merge = (own: Counts, holders: ReadonlyArray<Holder>): Counts => {
  if (holders.length === 0) return own
  const others = holders.map(holder => holder.counts)
  const sum = (of: (counts: Counts) => number) => others.reduce((total, counts) => total + of(counts), of(own))

  return {
    // The settle delay stays this server's: the list places the rows it holds with it.
    ...own,
    all: sum(counts => counts.all),
    archived: sum(counts => counts.archived),
    pinned: sum(counts => counts.pinned),
    done: sum(counts => counts.done),
    unread: sum(counts => counts.unread),
    answered: sum(counts => counts.answered),
    elsewhere: [
      ...own.elsewhere,
      ...holders.flatMap(({ name, counts: { working, inLine, waiting } }) => (working + inLine + waiting === 0 ? [] : [{ name, working, inLine, waiting }])),
    ],
    attention: sum(counts => counts.attention),
    sections: {
      'needs-you': sum(counts => counts.sections['needs-you']),
      pinned: sum(counts => counts.sections.pinned),
      active: sum(counts => counts.sections.active),
      failed: sum(counts => counts.sections.failed),
      idle: sum(counts => counts.sections.idle),
      done: sum(counts => counts.sections.done),
    },
    activeSubagents: [...own.activeSubagents, ...others.flatMap(counts => counts.activeSubagents)].slice(0, maxActiveSubagents),
    runningThreads: [...own.runningThreads, ...others.flatMap(counts => counts.runningThreads)].slice(0, maxActiveSubagents),
    subagents: [...own.subagents, ...others.flatMap(counts => counts.subagents)],
  }
}

/**
 * What the threads another installation shares add to the counts: the list draws them as rows, with the reader's own
 * marks. `attention` stays 0: the agent loop already counts a run here on such a thread by its id.
 */
const ofShared = (input: {
  readonly threads: ReadonlyArray<Thread>
  readonly facts: ReadonlyArray<ThreadFacts>
  readonly open: ReadonlyArray<string>
  readonly now: number
  readonly settleAfter: number
}): Counts => {
  const live = new Map(input.threads.flatMap(thread => (thread.archivedAt === null ? [[thread.id, thread.updatedAt] as const] : [])))
  const facts = input.facts.flatMap(fact => {
    const updatedAt = live.get(fact.thread)
    // A shared row arrives without a message count, so the list never files it under drafts: neither does its count.
    return updatedAt === undefined
      ? []
      : [{ ...fact, empty: false, settled: ThreadSections.settledNow({ facts: fact, updatedAt, now: input.now, settleAfter: input.settleAfter }) }]
  })
  const unread = facts.filter(fact => fact.unread)

  return {
    all: live.size,
    archived: input.threads.length - live.size,
    pinned: facts.filter(fact => fact.pinned).length,
    done: facts.filter(fact => !fact.pinned && (fact.done || fact.settled)).length,
    unread: unread.length,
    answered: unread.filter(fact => fact.state !== 'working' && fact.state !== 'waiting').length,
    ...ThreadSections.workOf(facts),
    elsewhere: [],
    attention: 0,
    settleAfter: input.settleAfter,
    sections: ThreadSections.count({ facts, open: input.open, byProject: false }),
    activeSubagents: [],
    runningThreads: ThreadSections.runningThreads(facts),
    subagents: [],
  }
}

/** The counts of threads this server does not hold, added so `threads.counts` counts what `threads.list` lists (multiplayer M77). */
export class ThreadTally {
  static readonly merge = merge
  static readonly ofShared = ofShared
}
