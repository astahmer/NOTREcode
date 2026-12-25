import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { processState } from '@notrecode/kernel/process-state'
import type { Thread } from '@notrecode/threads/contracts'
import { Clock, Effect } from 'effect'

/** A thread as it stood when nothing was left unread in it: any message, rename or archive since moves `updatedAt`. */
interface Seen {
  readonly runId: string
  readonly updatedAt: number
}

/** Per kernel, so a plugin reload keeps what was found and two installations in one process never mix. */
const seenByKernel = processState({
  key: '@notrecode/agent-runtimes/nothing-unread#seen',
  make: () => new WeakMap<KernelShape, Map<string, Map<string, Seen>>>(),
})

/** A message stored in the same moment the thread was listed can carry the same time; a thread that fresh is read again. */
const freshMs = 60_000

/**
 * The threads a recovery pass of this process found nothing unread in, so the next pass of the same start leaves them
 * out. The comparison reads the stored thread, not an event, so a message another process posted (the server this one
 * replaces, during the hand-over) is seen too. In memory only: a new process looks at each thread once.
 */
export class NothingUnread {
  private static readonly seen = Effect.fnUntraced(function* (agent: string) {
    const kernel = yield* Kernel
    const agents = seenByKernel.get(kernel) ?? new Map<string, Map<string, Seen>>()
    seenByKernel.set(kernel, agents)
    const threads = agents.get(agent) ?? new Map<string, Seen>()
    agents.set(agent, threads)

    return threads
  })

  /** `thread` is the row read before its messages were. */
  static readonly keep = Effect.fnUntraced(function* (input: { readonly agent: string; readonly runId: string; readonly thread: Thread }) {
    if (input.thread.updatedAt > (yield* Clock.currentTimeMillis) - freshMs) return
    const threads = yield* NothingUnread.seen(input.agent)
    threads.set(input.thread.id, { runId: input.runId, updatedAt: input.thread.updatedAt })
  })

  /** The rows still to look at. What is known of a thread outside `rows` is dropped, so the list never outgrows one pass. */
  static readonly without = Effect.fnUntraced(function* <
    Row extends { readonly runId: string; readonly threadId: string; readonly thread?: Thread | undefined },
  >(input: { readonly agent: string; readonly rows: ReadonlyArray<Row> }) {
    const threads = yield* NothingUnread.seen(input.agent)
    const asked = new Set(input.rows.map(row => row.threadId))
    for (const threadId of threads.keys()) if (!asked.has(threadId)) threads.delete(threadId)

    return input.rows.filter(row => {
      const seen = threads.get(row.threadId)
      return seen === undefined || row.thread === undefined || seen.runId !== row.runId || seen.updatedAt !== row.thread.updatedAt
    })
  })
}
