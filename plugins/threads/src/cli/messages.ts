import { Caller, type CallerShape, defineCliCommand, failure, Output, readInput, render, renderElement } from '@notrecode/cli-plugin'
import { Duration, Effect, Ref, Schema, Stream } from 'effect'
import { type Message, messagesList, messagesSend, messagesWatch, threadsGet } from '../contracts.ts'
import { MessagePages } from '../message-pages.ts'
import { type AuthorNames, messageText } from './message-text.ts'

/**
 * The command that reads the following page, filters and all: a reader who passed `--limit` or `--order` gets it back in
 * the hint they paste, so the copy returns exactly the next page instead of the default one.
 */
const nextPage = (options: {
  readonly thread: string
  readonly limit: number | undefined
  readonly order: 'asc' | 'desc' | undefined
  readonly next: number
}) =>
  `notre threads messages ${options.thread}${options.limit === undefined ? '' : ` --limit ${options.limit}`}${
    options.order === 'desc' ? ' --order desc' : ''
  } --cursor ${options.next}`

/**
 * The id of the thread an argument names: the same 8-character prefix `threads list`, the REPL prompt and `--resume`
 * show is an id here too (`threads.get` resolves a unique prefix), so every message command is handed the full id the
 * read behind it wants, and prints the id it resolved.
 */
const resolved = (caller: CallerShape, thread: string) => Effect.map(caller.invoke(threadsGet, { thread }), found => found.id)

/** An operation input with writable members, so a builder adds a key only when the command was given it. */
type Writable<T> = { -readonly [K in keyof T]: T[K] }

/**
 * `messages.list`'s input with only the keys the command was given: the contract declares them `optionalKey`, which
 * admits an absent key and refuses one holding `undefined`.
 */
const listInput = (options: {
  readonly thread: string
  readonly limit: number | undefined
  readonly cursor: number | undefined
  readonly order: 'asc' | 'desc' | undefined
}) => {
  const optional: Writable<Pick<typeof messagesList.input.Type, 'limit' | 'cursor' | 'order'>> = {}
  if (options.limit !== undefined) optional.limit = options.limit
  if (options.cursor !== undefined) optional.cursor = options.cursor
  if (options.order !== undefined) optional.order = options.order
  return { thread: options.thread, ...optional }
}

/** How many messages `threads tail` opens on without `--cursor`. */
const opensOn = 50

/** One page of a thread's messages; `next` is the `--cursor` of the following page. */
const messages = Effect.fn('threads messages')(function* (options: {
  readonly thread: string
  readonly limit: number | undefined
  readonly cursor: number | undefined
  readonly order: 'asc' | 'desc' | undefined
}) {
  const caller = yield* Caller
  const out = yield* Output
  const thread = yield* resolved(caller, options.thread)
  const page = yield* caller.invoke(messagesList, listInput({ ...options, thread }))
  yield* render(
    page,
    Effect.gen(function* () {
      // Two different nothings: a thread with no message yet has one thing to do, a page past the end has another.
      if (page.messages.length === 0)
        return yield* out.line(
          options.cursor === undefined
            ? `no messages yet; post one with \`notre threads send ${thread} "<text>"\``
            : `no messages on this page; the thread starts over with \`notre threads messages ${thread}\``,
        )
      const names = yield* messageText.authorNames(caller, page.messages)
      for (const message of page.messages) yield* out.line(messageText.line(message, names))
      if (page.partial) yield* out.status('older messages are still being added: this page may lack some; go on with the next one, or ask again in a while')
      if (page.next !== null) yield* out.status(`more messages: ${nextPage({ ...options, thread, next: page.next })}`)
    }),
  )
})

/** Posts a message as the configured participant without starting a turn (`notre chat` posts and runs one). */
const send = Effect.fn('threads send')(function* (options: { readonly thread: string; readonly text: string }) {
  const caller = yield* Caller
  const out = yield* Output
  const text = (yield* readInput(options.text)).trim()
  if (text.length === 0) return yield* failure('the message is empty', 'Pass the text as an argument, or - to read it from stdin.', 'invalid_value')
  const thread = yield* resolved(caller, options.thread)
  const message = yield* caller.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] })
  yield* render(message, out.line(`${message.seq}\t${message.id}`))
  yield* out.status(`posted; no turn started. \`notre chat ${thread} "<text>"\` runs one, \`notre threads steer\` reaches a running one.`)
})

/**
 * Follows a thread: what is already there after `--cursor` (without one, the newest messages), then each new message as it is posted. Each line (or JSONL
 * element) is one message whose `seq` is the cursor to resume from; Ctrl-C prints that resume command on stderr.
 * `messages.watch` delivers what this process posts at once; another process (a `notre serve`, a second shell) writes
 * the same database without reaching this process's subscription, so a `messages.list` poll every `pollMs` covers it.
 * Both feed one ordered sink that prints a seq once.
 * `once` is the stop a script or a pipe has, which cannot send Ctrl-C: page `messages.list` until it has no next page,
 * print the backlog and return, naming the cursor the following `--once` resumes from.
 */
const tail = Effect.fn('threads tail')(function* (options: {
  readonly thread: string
  readonly cursor: number | undefined
  readonly pollMs: number
  readonly once: boolean
}) {
  const caller = yield* Caller
  const out = yield* Output
  // Failing fast on an unknown id beats a silent stream that waits forever; a prefix resolves to the id the hints print.
  const thread = yield* resolved(caller, options.thread)
  const seen = yield* Ref.make(options.cursor)
  const names = yield* Ref.make<AuthorNames>(new Map())
  const off = yield* Ref.make(false)
  // A tail prints as messages arrive, so an author's name is resolved the first time it speaks. Without the plugin
  // the first attempt answers the empty map, and no later message pays for another call.
  const named = (message: Message) =>
    Effect.gen(function* () {
      const known = yield* Ref.get(names)
      if (known.has(message.author.id) || (yield* Ref.get(off))) return known
      const resolved = yield* messageText.authorNames(caller, [message])
      if (resolved.size === 0) yield* Ref.set(off, true)
      const merged: AuthorNames = new Map([...known, ...resolved])
      yield* Ref.set(names, merged)

      return merged
    })
  const print = (message: Message) =>
    Effect.gen(function* () {
      const last = yield* Ref.get(seen)
      if (last !== undefined && message.seq <= last) return false
      yield* Ref.set(seen, message.seq)
      yield* renderElement(
        message,
        Effect.flatMap(named(message), resolved => out.line(messageText.timedLine(message, resolved))),
      )

      return true
    })
  if (options.once) {
    // The same pages the poll reads, walked to the end instead of on a timer: what follows is over before the call
    // returns, so a caller gets a result, an exit code and a line on stderr rather than a stream to kill.
    let printed = 0
    yield* MessagePages.each(input => caller.invoke(messagesList, input), {
      query: { thread },
      after: options.cursor,
      why: 'tail --once prints everything after the cursor',
    }).pipe(
      Stream.runForEach(page =>
        Effect.gen(function* () {
          for (const message of page.messages) if (yield* print(message)) printed += 1
        }),
      ),
    )
    const last = yield* Ref.get(seen)
    return yield* out.status(printed === 0 || last === undefined ? 'nothing after the cursor.' : `next: notre threads tail ${thread} --cursor ${last}`)
  }
  if (options.cursor === undefined) {
    // Printed before anything is followed: the watch and the poll both go on from here, so neither can print a newer
    // message first and make the sink drop the older ones.
    const newest = yield* caller.invoke(messagesList, listInput({ thread, limit: opensOn, cursor: undefined, order: 'desc' }))
    if (newest.next !== null) yield* out.status(`the newest ${opensOn} messages; all of them: notre threads tail ${thread} --cursor 0`)
    for (const message of newest.messages.toReversed()) yield* print(message)
  }
  const watched = caller
    .stream(messagesWatch, { thread, cursor: (yield* Ref.get(seen)) ?? 0 })
    .pipe(Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])))
  const polled = Stream.tick(Duration.millis(options.pollMs)).pipe(
    Stream.mapEffect(() => Effect.flatMap(Ref.get(seen), cursor => caller.invoke(messagesList, listInput({ thread, limit: 500, cursor, order: undefined })))),
    Stream.flatMap(page => Stream.fromIterable(page.messages)),
  )
  yield* Stream.merge(watched, polled).pipe(
    Stream.runForEach(print),
    Effect.onInterrupt(() =>
      Effect.flatMap(Ref.get(seen), last =>
        out.status(last === undefined ? 'stopped before any message.' : `stopped; resume with: notre threads tail ${thread} --cursor ${last}`),
      ),
    ),
  )
})

/** Mirrors `messages.list`'s `order` literals; the contract stays the source of truth. */
const order = Schema.optionalKey(Schema.Literals(['asc', 'desc']).annotate({ description: 'asc (oldest first, default) | desc (newest first).' }))
const threadArgument = Schema.String.annotate({
  description: 'Thread id, or its first 8 characters (default: $NOTRE_THREAD_ID).',
})

export const listMessages = defineCliCommand({
  args: Schema.Struct({ thread: threadArgument }),
  flags: Schema.Struct({
    limit: Schema.optionalKey(Schema.Int.annotate({ description: 'Messages per page (1–500, default 50).' })),
    cursor: Schema.optionalKey(Schema.Int.annotate({ description: 'The `next` of the previous page (a message seq).' })),
    order,
  }),
  env: { thread: 'NOTRE_THREAD_ID' },
  run: ({ args, flags }) => messages({ thread: args.thread, limit: flags.limit, cursor: flags.cursor, order: flags.order }),
})

export const sendMessage = defineCliCommand({
  args: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id.' }),
    text: Schema.String.annotate({ description: 'The message text, or - to read it from stdin.' }),
  }),
  flags: Schema.Struct({}),
  run: ({ args }) => send({ thread: args.thread, text: args.text }),
})

export const tailThread = defineCliCommand({
  args: Schema.Struct({ thread: threadArgument }),
  flags: Schema.Struct({
    cursor: Schema.optionalKey(
      Schema.Int.annotate({
        description: 'Start after this message seq (the last one you saw); default: the newest 50 messages, or with --once the whole thread.',
      }),
    ),
    pollMs: Schema.optionalKey(Schema.Int.annotate({ description: 'How often to read messages other processes posted, in milliseconds (default 1000).' })),
    once: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Print the messages after --cursor and exit, instead of following the thread.' })),
  }),
  env: { thread: 'NOTRE_THREAD_ID' },
  run: ({ args, flags }) => tail({ thread: args.thread, cursor: flags.cursor, pollMs: flags.pollMs ?? 1000, once: flags.once ?? false }),
})
