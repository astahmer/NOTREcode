import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesList, threadsGet, threadsDeleted } from '@notrecode/threads/contracts'
import { Effect, Option } from 'effect'
import { registered } from './registry.ts'

/** A thread a fork holds a copy of, and the last seq of the copy: every message up to it was written there. */
export interface ForkOrigin {
  readonly threadId: string
  readonly seq: number
}

/**
 * The threads a fork was copied from, nearest first: empty for a thread nobody forked. A fork repeats the prompt of its
 * source up to the copied message, so the provider's cache serves it; this is where that prompt is looked up. A source
 * deleted for good is still named and the chain goes on past it, so the cache key stays the first thread's id.
 */
const originsOf = Effect.fn('fork origins')(function* (threadId: string) {
  const kernel = yield* Kernel
  const origins: Array<ForkOrigin> = []
  if (!(yield* registered(threadsGet.id))) return origins
  const seen = new Set([threadId])
  let current = threadId
  while (true) {
    const thread = Option.getOrUndefined(yield* Effect.option(kernel.invoke(threadsGet, { thread: current })))
    const purged = thread === undefined ? Option.getOrNull(yield* Effect.option(kernel.invoke(threadsDeleted, { thread: current }))) : null
    const source = thread === undefined ? (purged?.forkedFrom ?? null) : thread.importedFrom === null ? thread.forkedFrom : null
    if (source === null || seen.has(source.threadId)) return origins
    seen.add(source.threadId)
    origins.push({ threadId: source.threadId, seq: Math.min(source.seq, origins.at(-1)?.seq ?? source.seq) })
    current = source.threadId
  }
})

/** The thread at the start of the chain: the thread itself when nobody forked it. */
const rootOf = (input: { readonly threadId: string; readonly origins: ReadonlyArray<ForkOrigin> }) => input.origins.at(-1)?.threadId ?? input.threadId

/** The ids a copied message has in the threads it was copied from, nearest first. Seqs are kept by a fork, ids are not. */
const sourceMessages = Effect.fn('fork source messages')(function* (input: { readonly origins: ReadonlyArray<ForkOrigin>; readonly seq: number }) {
  const kernel = yield* Kernel
  const holding = input.origins.filter(origin => input.seq <= origin.seq)
  const found = yield* Effect.forEach(holding, origin =>
    kernel.invoke(messagesList, { thread: origin.threadId, cursor: Math.max(0, input.seq - 1), limit: 1 }).pipe(
      Effect.map(page => page.messages.filter(message => message.seq === input.seq).map(message => message.id)),
      Effect.orElseSucceed((): Array<string> => []),
    ),
  )

  return found.flat()
})

/**
 * What a fork is told, right after the copied messages. It names the source by id and not by title, because a renamed
 * thread must not move the bytes a provider cached.
 */
const noteOf = (origin: ForkOrigin) =>
  [
    '<thread-lineage>',
    `This thread is a fork: every message above was copied from thread ${origin.threadId}. Continue here from what is above.`,
    'That thread goes on separately: it does not see what is posted here, and nothing it does later appears here.',
    '</thread-lineage>',
  ].join('\n')

export class ForkOrigins {
  static readonly of = originsOf
  static readonly root = rootOf
  static readonly sourceMessages = sourceMessages
  static readonly note = noteOf
}
