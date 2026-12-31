import type { ThreadCounts, ThreadFacts } from '../facts-contracts.ts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageDialogs } from '@notrecode/web-plugin/dialog'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { ThreadGuesses } from '@notrecode/web-plugin/thread-guesses'
import { Array, Clock, Effect } from 'effect'

/** One question for the entire selection, including descendants outside the loaded list. */
export class DoneCheck {
  /** What a row-menu mark sends to `threads.mark`; a snooze's time is read here, so the view stays pure. */
  static input(mark: string, now: number, until?: number) {
    if (mark === 'pin' || mark === 'unpin') return { pinned: mark === 'pin' }
    if (mark === 'done' || mark === 'undone') return { done: mark === 'done' }
    if (mark === 'snooze-hour') return { snoozedUntil: now + 3_600_000 }
    if (mark === 'snooze-tomorrow') {
      const tomorrow = new Date(now)
      tomorrow.setDate(tomorrow.getDate() + 1)
      tomorrow.setHours(9, 0, 0, 0)
      return { snoozedUntil: tomorrow.getTime() }
    }
    if (mark === 'snooze-preset') return { snoozedUntil: until ?? now }
    if (mark === 'wake') return { snoozedUntil: null }
    return { unread: true as const }
  }

  static mark(client: KernelClient['Service'], ids: ReadonlyArray<string>, mark: string, until?: number) {
    return Effect.gen(function* () {
      if (mark === 'done' && !(yield* DoneCheck.confirm(ids).pipe(Effect.provideService(KernelClient, client)))) return false
      const contracts = yield* pageCode(() => import('../facts-contracts.ts'))
      const input = DoneCheck.input(mark, yield* Clock.currentTimeMillis, until)
      for (const thread of ids) {
        yield* ThreadGuesses.during({
          guess: { _tag: 'Marked', threadId: thread, mark: input },
          write: client.invoke(contracts.threadsMark, { thread, ...input }),
        })
      }

      return true
    })
  }

  static words(selected: ReadonlySet<string>, counts: Pick<ThreadCounts, 'subagents' | 'activeSubagents'>, facts: ReadonlyArray<ThreadFacts>) {
    // All ancestors are named, including idle intermediate parents. Count each selected tree only once.
    const nested = new Set<string>()
    for (const row of counts.activeSubagents) {
      const first = row.ancestors.findIndex(id => selected.has(id))
      if (first < 0) continue
      nested.add(row.thread)
      for (const ancestor of row.ancestors.slice(first + 1)) nested.add(ancestor)
    }
    const root = (id: string) => selected.has(id) && !nested.has(id)
    const children = counts.subagents.reduce((sum, row) => sum + (root(row.thread) ? row.working : 0), 0)
    const turns = facts.filter(row => root(row.thread) && row.state === 'working').length
    const jobs = facts.reduce((sum, row) => sum + row.jobs + row.backgroundJobs, 0)
    const parts = [
      turns && (turns === 1 ? '1 turn' : `${turns} turns`),
      children && (children === 1 ? '1 subagent' : `${children} subagents`),
      jobs && (jobs === 1 ? '1 background command' : `${jobs} background commands`),
    ].filter(Boolean)
    return parts.length === 0 ? '' : `${parts.join(', ')} ${turns + children + jobs === 1 ? 'is' : 'are'} still running.`
  }

  static confirm(ids: ReadonlyArray<string>) {
    return KernelClient.use(client =>
      Effect.gen(function* () {
        const contracts = yield* pageCode(() => import('../facts-contracts.ts'))
        const counts = yield* client.invoke(contracts.threadsCounts, {})
        const selected = new Set(ids)
        const below = counts.activeSubagents.filter(row => row.ancestors.some(id => selected.has(id)))
        const nested = below.map(row => row.thread)
        const batches = yield* Effect.forEach(Array.chunksOf([...new Set([...ids, ...nested])], 100), threads =>
          client.invoke(contracts.threadsFacts, { threads }),
        )
        const facts = batches.flatMap(batch => batch.facts)
        const words = DoneCheck.words(selected, counts, facts)
        if (words === '') return true
        return yield* pageDialogs.confirm({
          plugin: 'threads',
          title: ids.length === 1 ? 'Mark done anyway?' : `Mark ${ids.length} threads done anyway?`,
          body: `${words} Work will continue.`,
          confirmLabel: 'Mark done',
          tone: 'primary',
          decidedBy: 'human',
        })
      }),
    )
  }
}
