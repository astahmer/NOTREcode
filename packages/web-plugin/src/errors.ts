import type { ClientError } from '@notrecode/transport/client'
import { Option, Schema } from 'effect'

/**
 * The transport's own failures (`Disconnected`, `Unauthenticated`, `ProtocolError`) and the invoke errors beside them,
 * re-exported for the packages that show a page's failures: a layout store names this type in its error channel, so a
 * caller can `catchTag` one instead of reading a message.
 */
export type { ClientError }

const ErrorShape = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Unknown),
  /** Who refused, on a denial. */
  by: Schema.optionalKey(Schema.String),
})

/** The operation's own error a call by id (`invokeById`) gets inside `OperationFailed`, whose top level has no message. */
const WrappedShape = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
})

/**
 * The tags this page has words of its own for: the transport's and the kernel's invoke errors, plus the operation
 * errors the page meets most (a run that is gone, an agent with no model, a spent budget). A tag renamed at its source
 * breaks compilation here instead of falling back silently to the server's CLI-shaped hint.
 *
 * A tag outside this union that is renamed at its source does not break here; the page then keeps the server's hint,
 * which `nextStep` covers.
 */
type RemedyTag =
  | ClientError['_tag']
  | 'RunNotFound'
  | 'AgentModelMissing'
  | 'TurnRouteMissing'
  | 'TurnRouteLost'
  | 'BudgetExceeded'
  | 'AnnotationLimit'
  | 'TransportError'

/** A remedy that may or may not exist: a tag in the union with no words yet is not an error. */
type Remedy = Partial<Record<RemedyTag, string>>

/**
 * What this page can do about a tag, in place of the CLI-shaped hint the server sends. A failure used to open with its
 * internal tag (`TransportError: socket closed`) and go on with a config command nobody reading the thread can run; each
 * entry here is the words for what happened and the one step the page itself offers. A tag no entry covers keeps the
 * server's hint, and `nextStep` covers the rest.
 */
const remedies: ReadonlyMap<string, string> = new Map(
  Object.entries({
    // transport lost
    Disconnected: 'the connection dropped; retry when the dot turns green',
    // the page has no token of its own to re-mint: the host command does
    Unauthenticated: 'the session ended — open a fresh link from `notre web login` on the host',
    // an error the browser threw around a call, which is a lost socket in this page's words
    TransportError: 'the connection dropped; retry when the dot turns green',
    // run gone
    RunNotFound: 'send a new message, or ⌘K › Traces to see how it ended',
    // model missing
    AgentModelMissing: 'no model is connected yet — add an AI account, or run notre setup on the host',
    // nothing named what the turn runs on
    TurnRouteMissing: 'this thread has no model yet — pick one in the composer’s model picker, then send again',
    // the remembered route cannot run any more (account removed, model retired) and is never swapped
    TurnRouteLost: 'the model this thread remembers can no longer run — pick another in the composer’s model picker, then send again',
    // permission denied
    OperationDenied: 'this install does not allow it; ask the owner to expose it, or ⌘K › Traces to see the refusal',
    // budget exceeded
    BudgetExceeded: 'resume it from the budget chip',
    AnnotationLimit: 'send the message that carries them, or delete some first',
  } satisfies Remedy),
)

/** What happened, for the file errors that carry only a tag and a hint: the file's own page and a picture's card say the same. */
const facts: ReadonlyMap<string, string> = new Map([
  ['PathOutsideWorkspace', 'This file is outside the folders this project shows.'],
  ['FileNotFound', 'This file is gone.'],
  ['NotAFile', 'This is a folder, not a file.'],
  ['BinaryFile', 'This file has no preview.'],
  ['FileTooLarge', 'This file is too big to show.'],
  ['NotAnImage', 'This file is not a picture the page can show.'],
  ['ArtifactNotFound', 'The server no longer holds this file.'],
  ['PathImageUnread', 'This server does not read files for this page.'],
])

const storageFailed = 'The server could not read or save this — try again in a moment, and check that its disk has room'

/**
 * Failures whose own message names a row id or a database's error: the whole line, in place of message and hint. Owner
 * 2026-12-24: the composer and the comment box showed words written for whoever writes the call.
 */
const sentences: ReadonlyMap<string, string> = new Map([
  ['ThreadNotFound', 'This thread is no longer here — pick another one in the list'],
  ['ThreadArchived', 'This thread is archived — restore it from its menu, then send again'],
  ['AnnotationNotFound', 'This annotation was sent or deleted already — reload the page to see the ones left'],
  ['AnnotationThreadUnknown', 'This thread is no longer here — pick another one in the list'],
  ['AnnotationStorageFailure', storageFailed],
  ['DraftStorageFailure', storageFailed],
  ['ThreadsStorageFailure', storageFailed],
])

/** A hint for whoever writes the call: it names a Schema or an operation that lists them. */
const callerHint = /\bSchema\b|tools\.list|operations\.explain/u

/** A denial that passes by itself or with a new session, by the name it is refused under: nobody has to allow anything. */
const passingDenials: ReadonlyMap<string, string> = new Map([
  ['transport/limits', 'try again in a moment'],
  ['transport/session', 'reload the page to sign in again, then retry'],
])

/** The one next step a page always has when nothing else says what to do. */
const nextStep = 'retry, or ⌘K › Traces to see why'

/** Where a Schema error's own text begins to name the argument: `… at ["text"]`. */
const argumentPath = /\s+at \[(?:"|\d)/u
const schemaWords = /^(?:Expected|Missing key|Unexpected key)\b/u

/**
 * A refused input in words for the person who typed it. A Schema error speaks to whoever writes the call (`Expected a
 * value with a length of at most 4000 at ["text"]`, "tools.list shows its JSON Schema"), so its text never reaches the
 * page; a check that carries words of its own (`a due day is YYYY-MM-DD`) keeps them, and a request over the server's
 * size limit says so without its bytes. Undefined for a refusal that was written for a reader already.
 */
const refusedInput = (message: string): string | undefined => {
  if (message.startsWith('the request frame ')) return 'This is too large to send at once — shorten it, or send its files one at a time'
  const at = message.search(argumentPath)
  const said = (at < 0 ? message : message.slice(0, at)).trim()
  const raw = schemaWords.test(said)
  if (at < 0 && !raw) return undefined
  if (!raw && said !== '') return `${said} — correct it`
  const limit = /length of at most (\d+)/u.exec(said)?.[1]
  if (limit !== undefined) return `This is longer than the limit of ${Number(limit).toLocaleString('en-US')} — shorten it`
  return 'This was not accepted and nothing was changed — check what you entered'
}

/** A failed call in the page's words: the line to draw, and the wire tag kept apart for `data-error-tag`. */
export interface DescribedError {
  readonly text: string
  /** What happened alone, for a view that draws the next step as a button. */
  readonly said: string
  /**
   * The line of a card in a file's place: what happened to the file in one sentence, without the hint the server writes
   * for an agent (`fs.glob`…); for any other failure the whole `text`, which keeps its next step.
   */
  readonly card: string
  readonly tag: string
}

/** A value that is not a wire error at all (a thrown `Error`, a rejected promise): one line, no tag. */
const unfiled: DescribedError = {
  text: 'Request failed; retry, or reload the page.',
  said: 'The request failed.',
  card: 'Request failed; retry, or reload the page.',
  tag: '',
}

/** A failed operation in the words of the page: what happened, then one step this page can take, and the wire tag beside
 * it so a card can carry the tag as data instead of in the sentence. Wire errors, typed operation errors and transport
 * errors all end up here, so the UI never shows `[object Object]`.
 *
 * A wire error may carry an empty `message` beside its `reason` (a `Schema.TaggedError` without one) and may send only
 * the word `failed`, so the first message-or-reason with words of its own wins and `failed` alone counts as none; an
 * `OperationFailed` (a call by id) has none of its own, so its wrapped error's come after. A tag
 * in `remedies` has a remedy this page can act on, which replaces the server's CLI-shaped hint: a first turn with no
 * model used to print a config command nobody reading the thread can run.
 */
export const explainError = (error: unknown): DescribedError => {
  const decoded = Schema.decodeUnknownOption(ErrorShape)(error)
  if (Option.isNone(decoded)) return unfiled
  const { _tag: tag, hint, by } = decoded.value
  // M67: a call by id fails with `OperationFailed` around the operation's error; its words are the wrapped error's, as the
  // CLI prints them. Without them Settings › Profiles said what to revoke but not what still shares.
  const wrapped = Option.getOrUndefined(Schema.decodeUnknownOption(WrappedShape)(decoded.value.error))
  const known = sentences.get(tag) ?? sentences.get(wrapped?._tag ?? '')
  if (known !== undefined) return { text: known, said: `${known.split(' — ')[0]}.`, card: known, tag }
  const first = [decoded.value.message, decoded.value.reason, wrapped?.message, wrapped?.reason]
    .find(candidate => candidate !== undefined && candidate.trim() !== '')
    ?.trim()
  const said = first === undefined || first === 'failed' ? '' : first
  if (tag === 'InvalidInput' || wrapped?._tag === 'InvalidInput') {
    const plain = refusedInput(said)
    if (plain !== undefined) return { text: plain, said: plain, card: plain, tag }
  }
  const step =
    passingDenials.get(by ?? '') ??
    remedies.get(tag) ??
    remedies.get(wrapped?._tag ?? '') ??
    (hint === undefined || hint.trim() === '' || callerHint.test(hint) ? undefined : hint.trim())
  const fact = facts.get(tag) ?? facts.get(wrapped?._tag ?? '')
  const text = said === '' ? (step ?? `Something went wrong — ${nextStep}`) : `${said} — ${step ?? nextStep}`
  return { text, said: fact ?? (said === '' ? 'Something went wrong.' : said), card: fact ?? text, tag }
}

/** The one line a failure shows: `explainError`'s words, for the callers that render a string. */
export const describeError = (error: unknown): string => explainError(error).text
