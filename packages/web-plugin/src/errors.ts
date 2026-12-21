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
})

/** The operation's own error a call by id (`invokeById`) gets inside `OperationFailed`, whose top level has no message. */
const WrappedShape = Schema.Struct({ message: Schema.optionalKey(Schema.String), reason: Schema.optionalKey(Schema.String) })

/**
 * The tags this page has words of its own for: the transport's and the kernel's invoke errors, plus the operation
 * errors the page meets most (a run that is gone, an agent with no model, a spent budget). A tag renamed at its source
 * breaks compilation here instead of falling back silently to the server's CLI-shaped hint.
 *
 * A tag outside this union that is renamed at its source does not break here; the page then keeps the server's hint,
 * which `nextStep` covers.
 */
type RemedyTag = ClientError['_tag'] | 'RunNotFound' | 'AgentModelMissing' | 'TurnRouteMissing' | 'TurnRouteLost' | 'BudgetExceeded' | 'TransportError'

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
  } satisfies Remedy),
)

/** The one next step a page always has when nothing else says what to do. */
const nextStep = 'retry, or ⌘K › Traces to see why'

/** A failed call in the page's words: the line to draw, and the wire tag kept apart for `data-error-tag`. */
export interface DescribedError {
  readonly text: string
  readonly tag: string
}

/** A value that is not a wire error at all (a thrown `Error`, a rejected promise): one line, no tag. */
const unfiled: DescribedError = { text: 'Request failed; retry, or reload the page.', tag: '' }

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
  const { _tag: tag, hint } = decoded.value
  // M67: a call by id fails with `OperationFailed` around the operation's error; its words are the wrapped error's, as the
  // CLI prints them. Without them Settings › Profiles said what to revoke but not what still shares.
  const wrapped = Option.getOrUndefined(Schema.decodeUnknownOption(WrappedShape)(decoded.value.error))
  const first = [decoded.value.message, decoded.value.reason, wrapped?.message, wrapped?.reason]
    .find(candidate => candidate !== undefined && candidate.trim() !== '')
    ?.trim()
  const said = first === undefined || first === 'failed' ? '' : first
  const step = remedies.get(tag) ?? (hint?.trim() === '' ? undefined : hint?.trim())
  if (said === '') return { text: step ?? `Something went wrong — ${nextStep}`, tag }
  return { text: step === undefined ? `${said} — ${nextStep}` : `${said} — ${step}`, tag }
}

/** The one line a failure shows: `explainError`'s words, for the callers that render a string. */
export const describeError = (error: unknown): string => explainError(error).text
