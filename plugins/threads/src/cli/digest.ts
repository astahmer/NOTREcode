import { Caller, defineCliCommand, Output, render } from '@notrecode/cli-plugin'
import { messageText } from './message-text.ts'
import { messagesList, threadsGet } from '../contracts.ts'
import { MessagePages } from '../message-pages.ts'
import { Effect, Schema } from 'effect'
import { runsList } from '@notrecode/runs/contracts'
import { digestMarkdown, digestThread } from './thread-digest.ts'

/** At most this many messages: a digest stays a bounded read. */
const digested = 10_000

/** Reads the whole thread (bounded) and its newest run, then derives the digest without a model call. */
const digest = Effect.fn('runs digest')(function* (thread: string) {
  const caller = yield* Caller
  const out = yield* Output
  const found = yield* caller.invoke(threadsGet, { thread })
  // `threads.get` resolves the short id a list prints; the pages and the run list take the full id it found.
  const id = found.id
  const { messages: collected, next } = yield* MessagePages.upTo(input => caller.invoke(messagesList, input), { query: { thread: id }, atMost: digested })
  const [run] = yield* caller.invoke(runsList, { threadId: id, limit: 1 })
  const result = digestThread({ thread: found, messages: collected, run, truncated: next !== null })
  // The JSON document keeps participant ids (scripts match on them); the Markdown a person reads names them.
  yield* render(
    result,
    Effect.gen(function* () {
      const names = yield* messageText.authorNames(caller, collected)
      const named = names.size === 0 ? result : digestThread({ thread: found, messages: collected, run, truncated: next !== null, names })
      yield* out.line(digestMarkdown(named))
    }),
  )
})

/**
 * `notre threads digest` reads a thread's newest run beside its messages, and `@notrecode/runs` is the package that already
 * depends on `@notrecode/threads` (the reverse edge would be a workspace cycle), so this command is declared here.
 */
export const digestThreadCommand = defineCliCommand({
  args: Schema.Struct({ thread: Schema.String.annotate({ description: 'Thread id (default: $NOTRE_THREAD_ID).' }) }),
  flags: Schema.Struct({}),
  env: { thread: 'NOTRE_THREAD_ID' },
  run: ({ args }) => digest(args.thread),
})
