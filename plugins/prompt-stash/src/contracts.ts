import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The prompt library, migrated from `@dshfiles/prompt-stash` (MIT): `src/library.ts` for the contract and limits,
 * `src/library-api.ts` for the Host methods, `src/store.ts` for the durable library.
 *
 * The DSH Host exposed three API methods (`state`, `save`, `remove`); here they are `prompts.list`, `prompts.save` and
 * `prompts.remove`, so the CLI, the web UI and agents call the same behavior.
 */

/** Rows the library keeps by default. Ported from the DSH plugin's `MAX_PROMPTS`. */
export const maxPrompts = 50
/** Characters a default prompt title may hold. Ported from `MAX_PROMPT_TITLE_LENGTH`. */
export const maxPromptTitleLength = 100
/** Characters a prompt body may hold. Ported from `MAX_PROMPT_TEXT_LENGTH`. */
export const maxPromptTextLength = 20_000
/** Title + text characters the library keeps by default. Ported from the plugin's `MAX_LIBRARY_CHARACTERS` check. */
export const maxLibraryCharacters = 450_000

const PromptId = Schema.String.check(Schema.isUUID())
const PromptRevision = Schema.String.check(Schema.isUUID())
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** A prompt body is stored raw: markup and whitespace are kept exactly as saved. */
const PromptText = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxPromptTextLength))
/** A title is trimmed at the boundary; an omitted title comes from the first line of the body. */
const PromptTitle = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(maxPromptTitleLength))

/** The title and body of one prompt, without the identity and revision the library owns. */
export const PromptContent = Schema.Struct({ title: PromptTitle, text: PromptText })
export type PromptContent = typeof PromptContent.Type

export const SavedPrompt = Schema.Struct({
  id: PromptId,
  /** Minted on every applied write, so a caller detects a change it did not make. */
  revision: PromptRevision,
  title: PromptTitle,
  text: PromptText,
  /** Epoch milliseconds, from the Effect `Clock`. */
  updatedAt: Count,
})
export type SavedPrompt = typeof SavedPrompt.Type

/** The shared library, newest edit first. `revision` is monotone, so a slow read never overwrites a newer one. */
export const PromptLibrary = Schema.Struct({
  revision: Count,
  prompts: Schema.Array(SavedPrompt),
})
export type PromptLibrary = typeof PromptLibrary.Type

/**
 * A write's outcome. `conflict`: the stored prompt revision is not the one the caller saw. `limit`: the library bound
 * would be exceeded. Both change nothing, and return the current library so the caller can re-render it.
 */
const PromptMutationKind = Schema.Literals(['applied', 'conflict', 'limit'])
type PromptMutationKind = typeof PromptMutationKind.Type

export const PromptMutation = Schema.Struct({
  kind: PromptMutationKind,
  revision: Count,
  prompts: Schema.Array(SavedPrompt),
})
export type PromptMutation = typeof PromptMutation.Type

export class PromptInputInvalid extends Schema.TaggedError<PromptInputInvalid>()('PromptInputInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class PromptStorageFailure extends Schema.TaggedError<PromptStorageFailure>()('PromptStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What an input that does not fit, or a store that does not answer, fails with. */
const InputOrStorageError = Schema.Union([PromptInputInvalid, PromptStorageFailure])

export const promptsList = defineOperation({
  id: 'prompts.list',
  kind: 'query',
  description:
    'List saved prompt snippets, newest edit first, with the library revision. `search` keeps the prompts whose id, title and body hold every character of the query in order (case-insensitive); `limit` caps the rows. Read-only.',
  input: Schema.Struct({
    search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxPrompts }))),
  }),
  output: PromptLibrary,
  error: PromptStorageFailure,
})

/** `expectedRevision: null` creates a prompt that must not exist yet; a revision updates only the prompt at it. */
const SaveInput = Schema.Struct({
  /** Omit to let the library mint the id. */
  id: Schema.optionalKey(PromptId),
  /** Omit to label the prompt from the first line of `text`. */
  title: Schema.optionalKey(PromptTitle),
  text: PromptText,
  expectedRevision: Schema.NullOr(PromptRevision),
}).check(Schema.makeFilter(value => (value.expectedRevision === null || value.id !== undefined ? true : 'id is required when expectedRevision is set')))

export const promptsSave = defineOperation({
  id: 'prompts.save',
  kind: 'mutation',
  description:
    'Save one reusable prompt snippet. Runs only when the person asked. Without `id` it creates a prompt, labelled from the first line of `text` unless `title` is given; with `id` it updates only when `expectedRevision` is the stored per-prompt revision, else nothing changes and the result is `conflict`. An update without `title` keeps the stored title. Past the prompt-count or total-character bound the result is `limit` and nothing changes. Returns the whole library so the caller does not need a second read.',
  input: SaveInput,
  output: PromptMutation,
  error: InputOrStorageError,
})

export const promptsRemove = defineOperation({
  id: 'prompts.remove',
  kind: 'mutation',
  description:
    'Delete one saved prompt snippet. Runs only when the person asked. It removes the prompt only when `expectedRevision` is the stored revision; otherwise the result is `conflict` and the prompt is kept. Irreversible: `confirm: true` is required. Returns the whole library.',
  input: Schema.Struct({ id: PromptId, expectedRevision: PromptRevision, confirm: Schema.Literal(true) }),
  output: PromptMutation,
  error: PromptStorageFailure,
})

/** Rows one page of the history holds at most, and by default. */
const maxHistoryPage = 100
export const historyPage = 30
/** The longest prompt the history lists: what the message box takes back at once (`page.composer.type`). */
export const maxHistoryPromptLength = 100_000

/** One message the caller wrote, as the message box takes it back: its text alone, whole. */
export const PastPrompt = Schema.Struct({
  /** The message's id. */
  id: Schema.String,
  thread: Schema.String,
  /** The thread's title now. */
  title: Schema.String,
  text: Schema.String,
  /** When it was sent, epoch milliseconds. */
  at: Schema.Int,
})
export type PastPrompt = typeof PastPrompt.Type

const PromptHistoryPage = Schema.Struct({
  prompts: Schema.Array(PastPrompt),
  next: Schema.NullOr(Schema.String),
})

export const promptsHistory = defineOperation({
  id: 'prompts.history',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The messages the caller wrote, across the threads of this installation `threads.list` names to them (archived ones included, side chats and temporary threads not), newest first and each text once per page. `search` keeps the prompts that hold every word of the query (case-insensitive). A page reads a bounded number of threads, so it can hold few prompts, or none, and still have a `next`: go on from there until it is null. Only for a person asking for themselves. Read-only.',
  input: Schema.Struct({
    search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxHistoryPage }))),
    cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500_000))).annotate({
      description: 'The `next` of the previous page, with the same `search`; omit for the newest prompts.',
    }),
  }),
  output: PromptHistoryPage,
  error: InputOrStorageError,
})

/** The prompt operations a CLI may call, in one list: what `notre ops list` shows for this plugin. */
export const operations = [promptsList, promptsSave, promptsRemove, promptsHistory] as const

/**
 * The plugin configuration (`plugins.builtin.prompt-stash.config` once a runtime lists it). Both bounds default to the
 * values the DSH plugin shipped, so installing the plugin changes nothing until a configuration narrows them.
 */
export const PromptStashOptions = Schema.Struct({
  /** Rows the library keeps; a write past it returns `limit` and changes nothing. Default 50. */
  maxPrompts: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))).annotate({
    description: 'Rows the library keeps; a write past it returns `limit` and changes nothing. Default 50.',
  }),
  /** Total title + body characters the library keeps; a write past it returns `limit` and changes nothing. Default 450 000. */
  maxLibraryCharacters: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 10_000_000 }))).annotate({
    description: 'Total title + body characters the library keeps; a write past it returns `limit` and changes nothing. Default 450 000.',
  }),
})
export type PromptStashOptions = typeof PromptStashOptions.Type
