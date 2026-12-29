import { Effect, Match } from 'effect'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { ThreadGuesses } from '@notrecode/web-plugin/thread-guesses'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { describeError } from '../errors.ts'
import type { KernelClient } from '../kernel-client.ts'
import { toasts } from '@notrecode/web-plugin/toast'
import { ThreadTabOps } from '@notrecode/threads/web/thread-tab-ops'
import type { ThreadAct } from './thread-tab-act.ts'

/**
 * What a thread tab's menu does to its thread (`page.thread.rename`, `.mark`, `.copy`): the kernel call or the
 * clipboard. A chunk of its own, loaded with the first one, so the threads plugin's Schemas stay out of the entry.
 */

/** A line for the person: a failure with the way to try again, or what a copy put on the clipboard. */
const told = (message: string) => Effect.sync(() => toasts.show({ message }))

const copied = Effect.fn('thread copy')(function* (options: {
  readonly client: KernelClient['Service']
  readonly threadId: string
  readonly what: 'id' | 'link'
}) {
  const text =
    options.what === 'id'
      ? options.threadId
      : yield* loadChunk(() => import('@notrecode/web-plugin/page-address')).pipe(
          // The public URL a running tunnel opened, read now: a link copied here must open on a friend's machine.
          Effect.tap(address => address.PageAddress.refresh(options.client)),
          Effect.map(address => address.PageAddress.of(`/?view=thread&thread=${options.threadId}`)),
          Effect.orElseSucceed(() => null),
        )
  const done = text === null ? false : yield* copyText(text).pipe(Effect.orElseSucceed(() => false))
  yield* told(done ? `Copied the thread ${options.what === 'id' ? 'ID' : 'link'}.` : 'Could not copy: select the text and copy it by hand.')
})

/** Runs one act on a thread; a failure becomes a toast that names the way to try again, never a defect. */
export const runThreadAct = (options: {
  readonly client: KernelClient['Service']
  readonly threadId: string
  readonly act: ThreadAct
}): Effect.Effect<void> => {
  const act = options.act
  return Match.valueTags(act, {
    Rename: act =>
      ThreadGuesses.during({
        guess: { _tag: 'Renamed', threadId: options.threadId, title: act.title },
        write: ThreadTabOps.rename(options.client, {
          thread: options.threadId,
          title: act.title,
          ...(act.expectedTitle === undefined ? {} : { expectedTitle: act.expectedTitle }),
        }),
        at: thread => thread.updatedAt,
      }).pipe(
        Effect.asVoid,
        Effect.catchTag('ThreadTitleChanged', error => told(`Kept “${error.title}”: it changed since this title was generated.`)),
        Effect.catch(error => told(`Could not rename the thread: ${describeError(error)}. Try Edit title again from the tab's menu.`)),
      ),
    Mark: act =>
      ThreadTabOps.mark(options.client, { thread: options.threadId, mark: act.mark }).pipe(
        Effect.asVoid,
        Effect.catch(error => told(`Could not change the thread's status: ${describeError(error)}. Try again from the tab's menu.`)),
      ),
    Copy: act => copied({ client: options.client, threadId: options.threadId, what: act.what }),
    GenerateTitle: () =>
      ThreadTabOps.generateTitle(options.client, options.threadId).pipe(
        Effect.tap(outcome =>
          Effect.sync(() => {
            const toast = ThreadTabOps.titleOutcomeToast(outcome)
            if (toast !== null) toasts.show(toast)
          }),
        ),
        Effect.asVoid,
      ),
    // The page's toast Undo after an archive: the thread comes back through `threads.watch`.
    Unarchive: () =>
      ThreadTabOps.unarchive(options.client, { thread: options.threadId }).pipe(
        Effect.asVoid,
        Effect.catch(error => told(`Could not restore the thread: ${describeError(error)}. Try Restore from its row.`)),
      ),
  })
}
