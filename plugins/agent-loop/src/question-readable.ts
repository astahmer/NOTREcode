import { isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { threadsTitles } from '@notrecode/threads/contracts'
import { threadsReadable } from '@notrecode/threads/facts'
import { Array, Effect } from 'effect'

/**
 * The threads among `threads` the reader may not read, asked of `threads.readable` (the threads plugin decides who reads a
 * thread). None without the threads plugin. A decision that fails ends the read: the rows are never shown whole.
 * Server only: the browser panel loads `question-board.ts`, which must not reach the kernel.
 */
export const unreadableThreadsOf = (threads: ReadonlyArray<string>): Effect.Effect<ReadonlySet<string>, never, Kernel> =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (threads.length === 0 || !(yield* isLoaded(kernel, threadsReadable.id))) return new Set<string>()
    const read = new Set((yield* kernel.invoke(threadsReadable, { threads: [...threads] })).threads)

    return new Set(threads.filter(thread => !read.has(thread)))
  }).pipe(Effect.orDie)

/** How many ids `threads.titles` takes in one call. */
const titlesPerRead = 100

/**
 * The threads among `threads` that belong to `project` (its folder), read with `threads.titles`. None without the threads
 * plugin: then no thread is known to be in a project. A read that fails ends the read, as `unreadableThreadsOf` does.
 */
export const threadsInProject = (threads: ReadonlyArray<string>, project: string): Effect.Effect<ReadonlySet<string>, never, Kernel> =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (threads.length === 0 || !(yield* isLoaded(kernel, threadsTitles.id))) return new Set<string>()
    const pages = yield* Effect.forEach(Array.chunksOf([...threads], titlesPerRead), chunk => kernel.invoke(threadsTitles, { threads: chunk }), {
      concurrency: 2,
    })

    return new Set(pages.flatMap(page => page.threads.flatMap(each => (each.project === project ? [each.id] : []))))
  }).pipe(Effect.orDie)
