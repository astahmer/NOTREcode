import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { watchOf } from '@notrecode/web-plugin/followed-watch'
import { questionsWatch } from '../question-contracts.ts'

/**
 * Every write to a question, unsettled, for a view's live read (`LiveRead` paces it): those of `thread` (asked, answered,
 * passed up), or every one that waits on the person where it is `''`; the connection is back after a drop, and the server's plugins were replaced.
 */
export const questionChanges = (thread: string, options: { readonly asks?: boolean } = {}) =>
  changeEvents({
    watch: [
      watchOf(questionsWatch, {
        input: { ...(thread === '' ? {} : { threadId: thread }), ...(options.asks === true ? { asks: true } : {}) },
        retried: true,
      }),
    ],
    reloads: true,
  })
