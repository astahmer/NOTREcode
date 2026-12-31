import { defineOperation } from '@notrecode/kernel/operation'
import { ModelError, ModelId } from '@notrecode/models/contracts'
import { ReadError, ThreadArchived } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

/**
 * The title seam: a short title for a thread from its first exchange. The default implementation (`thread-titles/model`)
 * asks the cheapest model this installation can call; a plugin replaces it — a local model, a rule, another prompt — by
 * contributing an `impl` that overrides that name:
 *
 * ```ts
 * contribute(threadsSuggestTitle).impl({ name: 'local', overrides: ['thread-titles/model'], run: suggestLocally })
 * ```
 *
 * The plugin calls it once per thread, after the first answer, and renames the thread only while its title is still the
 * one its first message gave it: a title a person typed always wins.
 */

/** No model can answer on this installation, and none could be recommended, or the chosen title model could not answer. */
export class ThreadTitleUnavailable extends Schema.TaggedError<ThreadTitleUnavailable>()('ThreadTitleUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** No title model is chosen: `thread-titles.model` is unset. */
export class ThreadTitleModelNotChosen extends Schema.TaggedError<ThreadTitleModelNotChosen>()('ThreadTitleModelNotChosen', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The thread was renamed while the title model was answering; the new title stays. */
export class ThreadTitleRenamedMeanwhile extends Schema.TaggedError<ThreadTitleRenamedMeanwhile>()('ThreadTitleRenamedMeanwhile', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A title is already being generated for this thread. */
export class ThreadTitleAlreadyRunning extends Schema.TaggedError<ThreadTitleAlreadyRunning>()('ThreadTitleAlreadyRunning', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The model answered nothing usable as a title (nothing, or only markup). */
export class ThreadTitleRefused extends Schema.TaggedError<ThreadTitleRefused>()('ThreadTitleRefused', {
  /** What the model answered, bounded. */
  answer: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const ThreadTitleSuggestion = Schema.Struct({
  /** One line, at most 60 characters, cleaned of escapes and markup. */
  title: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  /** The implementation that answered (`thread-titles/model`, or a plugin's), so a title is traceable. */
  suggestedBy: Schema.String,
  /** The model that answered, when the implementation is a model call. */
  model: Schema.NullOr(Schema.String),
  /** What the call spent, in micro-dollars; 0 when no model was called. */
  costMicros: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type ThreadTitleSuggestion = typeof ThreadTitleSuggestion.Type

const TitleSource = Schema.Literals(['first-exchange', 'current-thread'])

export const threadsSuggestTitle = defineOperation({
  id: 'threads.suggestTitle',
  kind: 'mutation',
  description:
    'Suggests a short title for a thread from its first message and the start of the first answer, or from the thread as it is now; it renames nothing. The default implementation spends a few tokens on the chosen title route unless `model` names one; a plugin may replace it. Runs only when the person asked, or when the thread-titles plugin titles a thread after its first exchange.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    source: Schema.optionalKey(TitleSource).annotate({
      description:
        'Which text to name it from: `first-exchange` (default: the first message from a person and the start of the first answer, for automatic titles) or `current-thread` (the thread’s messages as they are now, for a title asked for).',
    }),
    model: Schema.optionalKey(ModelId).annotate({
      description: 'The model this call asks; defaults to the configured title model, else the cheapest available one.',
    }),
  }),
  output: ThreadTitleSuggestion,
  error: Schema.Union([ThreadTitleUnavailable, ThreadTitleRefused, ModelError, ReadError]),
})

/** Why `threads.retitle` left a thread's title alone. */
export const RetitleSkip = Schema.Literals(['not-first-answer', 'not-started-by-a-person', 'named', 'renamed-meanwhile', 'same-title'])
export type RetitleSkip = typeof RetitleSkip.Type

export const threadsRetitle = defineOperation({
  id: 'threads.retitle',
  kind: 'mutation',
  description:
    'Renames a thread with the title `threads.suggestTitle` gives, once its first answer arrived: a thread a person started (no fork or import), or a subagent’s own thread while its title is still the generic one or its task’s first line, and not when someone renamed it during the call. `skipped` says why a title stayed. Runs only when the thread-titles plugin titles a thread after its first exchange.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    answer: Schema.String.annotate({ description: 'The id of the thread’s first agent answer; any other message is skipped.' }),
  }),
  output: Schema.Struct({ title: Schema.String, renamed: Schema.Boolean, skipped: Schema.NullOr(RetitleSkip) }),
  error: Schema.Union([ThreadTitleUnavailable, ThreadTitleRefused, ModelError, ReadError, ThreadArchived]),
})

const ThreadTitleGeneration = Schema.Struct({
  thread: Schema.String,
  title: Schema.String,
  previousTitle: Schema.String,
  outcome: Schema.Literals(['renamed', 'unchanged']),
  model: Schema.String,
})

export const threadsGenerateTitle = defineOperation({
  id: 'threads.generateTitle',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Suggests and applies a new title for a thread from the thread’s messages as they are now, using the title model chosen in `thread-titles.model` (an API model or a CLI subscription). Leaves an archived thread alone and never sends a message or a turn to the thread. `outcome` says whether the title changed. Runs only when the person asked.',
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }) }),
  output: ThreadTitleGeneration,
  error: Schema.Union([
    ThreadTitleModelNotChosen,
    ThreadTitleUnavailable,
    ThreadTitleRefused,
    ThreadTitleRenamedMeanwhile,
    ThreadTitleAlreadyRunning,
    ReadError,
    ThreadArchived,
  ]),
})

export const operations = [threadsSuggestTitle, threadsRetitle, threadsGenerateTitle] as const
