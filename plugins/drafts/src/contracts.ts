import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Shared drafts: a document several people and agents edit at once. The content is a CRDT (Yjs, `document.ts`), so two
 * editors that never saw each other's writes merge without a conflict; this file is the wire contract, and its bytes are
 * always base64 so every channel stays JSON.
 *
 * Adopted, not built: Yjs (MIT, 13.6.33) because it is pure TypeScript (no WASM, no async load), has one binary update
 * format with a trivial merge, and fits the Effect + Schema codebase as a value object. Automerge was rejected: its WASM
 * build doubles the install size and its API is asynchronous, for a feature that needs neither. See the README and
 * plans/09-decisions.md.
 */

/** A draft's body is one Yjs text. Named so a later plugin can add another type without renaming this one. */
export const draftTextName = 'text'

/** The Yjs map holding the draft's label, so a co-editor renames it through the same update stream as the body. */
export const draftMetaName = 'meta'

/** The map key the title lives under. */
export const draftTitleKey = 'title'

/** Characters one draft holds. A shared prompt or plan is small; past this a write is refused and nothing changes. */
export const maxDraftCharacters = 200_000

/** Decoded bytes one `drafts.update` may carry; updates are deltas, not whole documents. */
export const maxUpdateBytes = 8 * 1024 * 1024

/** Base64 of `maxUpdateBytes`, checked before the bytes are decoded: a channel never hands the plugin a huge string. */
const maxUpdateBase64Length = Math.ceil(maxUpdateBytes / 3) * 4 + 4

/** Updates a draft's log keeps before it is compacted into a snapshot. The log is a re-read window, not a history. */
export const defaultMaxLogUpdates = 64

/** Rows `drafts.list` returns at most. */
export const maxListLimit = 200

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const DraftId = Schema.String.check(Schema.isUUID())

/** A title labels a draft in a list; the CRDT owns the body, not the label. Trimmed at the boundary. */
const DraftTitle = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))

/** A reference to something else (a thread, a message): the id only, never a copy of its content. */
const DraftReference = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))

/**
 * The operation that owns a draft, for a body another plugin addresses by id rather than a person by name (a space page
 * body is owned by `spaces`). Owned drafts are left out of `drafts.list` and out of `maxDrafts`.
 */
const DraftOwner = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/u), Schema.isMaxLength(64))

/** What a thread's one shared draft is for. Today a single purpose: the composer. */
const DraftPurpose = Schema.Literal('composer')

/** One editor tab's cursor session: the client chooses it, so its own carets are not echoed back to it. */
const CursorSession = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64))

/** A caret offset as a Yjs relative position (base64), or null when the editor has no caret (blurred, or left). */
const CursorAnchor = Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))

/** The title a thread's composer draft is created with; the CRDT owns it afterwards, like any other draft title. */
export const composerDraftTitle = 'Composer'

/** Base64 of a Yjs update: a full state (`encodeStateAsUpdate`) or a delta a client produced from one. */
const DraftBytes = Schema.String.check(Schema.isMaxLength(maxUpdateBase64Length))

/** One shared draft's metadata. The body lives in the CRDT; `drafts.get` returns it with the state. */
export const DraftSummary = Schema.Struct({
  id: DraftId,
  title: DraftTitle,
  /** The thread this draft belongs to, or null: a reference, not a copy. */
  thread: Schema.NullOr(DraftReference),
  /** The message this draft was started from (a shared prompt or plan), or null: a reference, not a copy. */
  message: Schema.NullOr(DraftReference),
  /** The operation that owns this draft (its body is addressed by id, not listed), or null for a named draft. */
  owner: Schema.NullOr(DraftOwner),
  /** The project scope an owned draft belongs to, so a guard decides a body edit on it, or null. */
  project: Schema.NullOr(DraftReference),
  /** The participant id that created it, kept as a reference. */
  createdBy: Schema.String,
  createdAt: Millis,
  updatedAt: Millis,
  /** Body characters, kept as a column so listing never materializes a document. */
  characters: Count,
  /** The newest log position applied to this draft. It is the watch cursor. */
  seq: Count,
  /** Every log row at or below this position is folded into the stored snapshot. */
  compactedThrough: Count,
})
export type DraftSummary = typeof DraftSummary.Type

/** A draft and its content: the whole state, so a client can open a Yjs document offline and start editing. */
export const DraftDocument = Schema.Struct({
  draft: DraftSummary,
  text: Schema.String,
  state: DraftBytes,
  seq: Count,
})
export type DraftDocument = typeof DraftDocument.Type

/** One element of `drafts.watch`. `seq` is the resume cursor; a client reconnects with the last one it saw. */
export const DraftEvent = Schema.Union([
  Schema.TaggedStruct('Snapshot', {
    draft: DraftSummary,
    text: Schema.String,
    state: DraftBytes,
    seq: Count,
  }),
  Schema.TaggedStruct('Updated', {
    /** The draft's id: the watcher already holds the metadata from its snapshot. */
    draftId: Schema.String,
    /** The label after the delta, so a rename reaches a watcher on the same stream as the body. */
    title: DraftTitle,
    /** The delta to apply to the client's document. */
    update: DraftBytes,
    /** The whole body after the delta, so a terminal watcher does not need a CRDT to read it. */
    text: Schema.String,
    seq: Count,
  }),
  Schema.TaggedStruct('Removed', { draftId: Schema.String }),
  // Live, never stored: a caret announcement is an ephemeral element of the same stream as the edits.
  Schema.TaggedStruct('Cursor', {
    participant: Schema.Struct({ id: Schema.String, kind: Schema.String }),
    /** The tab that moved: a viewer keys its carets by it, and a session's departure clears exactly that one. */
    session: Schema.String,
    /** The caret start, or null once the editor blurred or left. */
    anchor: Schema.NullOr(Schema.String),
    /** The caret end of the selection. */
    head: Schema.NullOr(Schema.String),
    /** When it was announced, so a viewer drops a caret it stopped hearing about. */
    at: Millis,
  }),
])
export type DraftEvent = typeof DraftEvent.Type

export class DraftNotFound extends Schema.TaggedError<DraftNotFound>()('DraftNotFound', {
  draftId: Schema.String,
  hint: Schema.String,
}) {}

export class DraftInputInvalid extends Schema.TaggedError<DraftInputInvalid>()('DraftInputInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class DraftTooLarge extends Schema.TaggedError<DraftTooLarge>()('DraftTooLarge', {
  characters: Schema.Int,
  limit: Schema.Int,
  hint: Schema.String,
}) {}

export class DraftLimitReached extends Schema.TaggedError<DraftLimitReached>()('DraftLimitReached', {
  drafts: Schema.Int,
  limit: Schema.Int,
  hint: Schema.String,
}) {}

export class DraftStorageFailure extends Schema.TaggedError<DraftStorageFailure>()('DraftStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The shared composer is switched off in the configuration, so no draft is opened or created. */
export class DraftComposerOff extends Schema.TaggedError<DraftComposerOff>()('DraftComposerOff', {
  reason: Schema.Literal('composer-off'),
  hint: Schema.String,
}) {}

const WriteError = Schema.Union([DraftInputInvalid, DraftTooLarge, DraftLimitReached, DraftStorageFailure])
/** An edit names a draft that may be gone, so a missing one is a contract error of its own. */
const UpdateError = Schema.Union([DraftInputInvalid, DraftTooLarge, DraftNotFound, DraftStorageFailure])

export const draftsList = defineOperation({
  id: 'drafts.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'List shared drafts, most recently edited first, with their log position (the `drafts.watch` cursor). `search` keeps drafts whose id, title and body hold every character of the query in order (case-insensitive); `thread` keeps the drafts linked to one thread; `limit` caps the rows (default 50). An owned draft (a space page body) is not listed: read it with `drafts.get` by id. Read-only.',
  input: Schema.Struct({
    search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
    thread: Schema.optionalKey(DraftReference),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxListLimit }))),
  }),
  output: Schema.Struct({ drafts: Schema.Array(DraftSummary) }),
  error: DraftStorageFailure,
})

export const draftsGet = defineOperation({
  id: 'drafts.get',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'Read one shared draft: its metadata, its whole text and its CRDT state as base64. Apply the state to a Yjs document (`Y.applyUpdate`) to edit it offline, then send each `doc.on("update")` delta to `drafts.update`. Read-only.',
  input: Schema.Struct({ draftId: DraftId }),
  output: DraftDocument,
  error: Schema.Union([DraftNotFound, DraftStorageFailure]),
})

export const draftsOpen = defineOperation({
  id: 'drafts.open',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    "Open a thread's shared composer draft: the get-or-create every editor of that thread binds to, so it exists once per thread however many people open it at the same time (a first open creates it, every later one returns the same draft). Runs only when the user asked. Returns the whole state, ready to open as a Yjs document with `drafts.get`'s shape; `drafts.list` leaves composer drafts out, they are not named drafts. Fails with reason `composer-off` when `plugins.builtin.drafts.config.composer` is `off`.",
  input: Schema.Struct({ thread: DraftReference, purpose: DraftPurpose }),
  output: DraftDocument,
  error: Schema.Union([DraftComposerOff, DraftStorageFailure]),
})

export const draftsCreate = defineOperation({
  id: 'drafts.create',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Create a shared draft from an optional starting text, optionally linked to a thread and a message (a shared prompt or plan: references, not copies). `owner` marks the draft as owned by another operation (a space page body): its body is addressed by id with `drafts.get`, it stays out of `drafts.list` and out of the draft count, and `project` names the project scope a guard decides its edits on. Runs only when the user asked. The title defaults to the first line of the text and is a CRDT value like the body, so a co-editor can rename it with an update. Returns the draft with its whole state, ready to open as a Yjs document. Past the draft count or character bound nothing is created.',
  input: Schema.Struct({
    /** Omit to label the draft from the first line of `text`. */
    title: Schema.optionalKey(DraftTitle),
    text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(maxDraftCharacters))),
    /** The thread this draft belongs to. */
    thread: Schema.optionalKey(DraftReference),
    /** The message this draft was started from. */
    message: Schema.optionalKey(DraftReference),
    /** The operation that owns this draft: an owned draft is for an operation to address by id, not for `drafts.list`. */
    owner: Schema.optionalKey(DraftOwner),
    /** The project scope an owned draft belongs to, so a guard decides an edit on the page's scope. */
    project: Schema.optionalKey(DraftReference),
  }),
  output: DraftDocument,
  error: WriteError,
})

export const draftsUpdate = defineOperation({
  id: 'drafts.update',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Apply one edit to a shared draft: a CRDT update as base64, the bytes of a Yjs `doc.on("update")` delta produced from the state `drafts.get` or `drafts.watch` returned. The body and the title are both in the document, so a rename travels the same way. Runs only when the user asked. Concurrent editors never conflict: the update merges with what is stored, in any arrival order. Returns the new log position; past the character bound nothing changes.',
  input: Schema.Struct({ draftId: DraftId, update: DraftBytes }),
  output: Schema.Struct({
    draft: DraftSummary,
    seq: Count,
    /** Log rows the automatic compaction folded into the snapshot after this edit. */
    compacted: Count,
  }),
  error: UpdateError,
})

export const draftsAppend = defineOperation({
  id: 'drafts.append',
  kind: 'mutation',
  description:
    "Add to the end of a shared draft without reading its state: `text` joins the body (a blank line between them, nothing added to an empty body) and `items` join the JSON array kept under the meta key `metaKey` (a composer's pictures and files under `parts`). Both land as minimal CRDT edits, so a person typing in the draft keeps their position and their words. Runs only when the user asked (a message moved into a thread's composer). Returns the draft and its new log position; past the character bound nothing changes.",
  input: Schema.Struct({
    draftId: DraftId.annotate({ description: 'The shared draft to add to.' }),
    text: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(maxDraftCharacters)).annotate({ description: 'Text to join to the body after a blank line.' }),
    ),
    metaKey: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]*$/u), Schema.isMaxLength(64)).annotate({
        description: 'The meta key whose JSON array the items join (never the title).',
      }),
    ),
    items: Schema.optionalKey(Schema.Array(Schema.Json).annotate({ description: 'JSON values to add after the array already under the meta key.' })),
  }),
  output: Schema.Struct({ draft: DraftSummary, seq: Count }),
  error: UpdateError,
})

export const draftsCursor = defineOperation({
  id: 'drafts.cursor',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    "Announce the caller's live cursor and selection in one shared draft, as Yjs relative positions (base64) or null once the editor blurred or left. A client calls it as the caret moves. Nothing is stored: it is fanned out as a `Cursor` element of `drafts.watch` and dropped when the participant's watch ends, so a viewer never renders a caret that outlived its editor. Rate-limited: repeats within 100 ms for the same draft and session are held, and only the latest is fanned out when the 100 ms end. Runs only when the user moves the caret in a shared draft.",
  input: Schema.Struct({ draftId: DraftId, session: CursorSession, anchor: CursorAnchor, head: CursorAnchor }),
  output: Schema.Void,
  error: Schema.Union([DraftNotFound, DraftStorageFailure]),
})

export const draftsClaim = defineOperation({
  id: 'drafts.claim',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    "Claim one revision of a shared draft for one send, so a shared composer sends it once however many people press Send: the revision is the draft's log position (`seq`, the last one the caller's editor saw) and the text it sends. The first claim wins (`claimed: true`); every later claim of the same revision, including the winner's own second press, answers `claimed: false` with who claimed it and when, and the caller sends nothing. Another text at the same position is another revision. Runs only when the user pressed Send.",
  input: Schema.Struct({
    draftId: DraftId.annotate({ description: 'The shared draft being sent: a thread composer draft from `drafts.open`.' }),
    seq: Count.annotate({ description: "The draft's log position the sender's editor last saw (`drafts.watch` `seq`)." }),
    text: Schema.String.check(Schema.isMaxLength(maxDraftCharacters)).annotate({ description: 'The text the sender is about to send.' }),
  }),
  output: Schema.Struct({
    claimed: Schema.Boolean,
    /** The participant that claimed the revision first: the caller when `claimed`. */
    by: Schema.String,
    at: Millis,
  }),
  error: Schema.Union([DraftNotFound, DraftStorageFailure]),
})

export const draftsSnapshot = defineOperation({
  id: 'drafts.snapshot',
  kind: 'mutation',
  description:
    'Compact one shared draft now: fold the update log into a snapshot and drop the folded rows. Runs only when the user asked; the plugin also compacts on its own once the log passes its bound, so this is for a caller that knows nobody will reconnect in the meantime. Returns the compacted state, usable as a fresh base.',
  input: Schema.Struct({ draftId: DraftId }),
  output: Schema.Struct({
    draft: DraftSummary,
    text: Schema.String,
    state: DraftBytes,
    seq: Count,
    compactedThrough: Count,
    removedUpdates: Count,
  }),
  error: Schema.Union([DraftNotFound, DraftStorageFailure]),
})

export const draftsRemove = defineOperation({
  id: 'drafts.remove',
  kind: 'mutation',
  description:
    'Delete one shared draft and its log. Runs only when the user asked. Irreversible: `confirm: true` is required. Watchers of that draft end with a `Removed` event.',
  input: Schema.Struct({ draftId: DraftId, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: DraftSummary }),
  error: Schema.Union([DraftNotFound, DraftStorageFailure]),
})

export const draftsWatch = defineOperation({
  id: 'drafts.watch',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    "Follow one shared draft live: a snapshot (whole state, base64) first, then one delta per edit, in log order. The other participants' live carets arrive on the same stream as ephemeral `Cursor` elements; pass your own `session` so yours are not echoed back. Reconnect with the last `seq` you saw (`after`) to resume without gaps or duplicates; a watcher that fell past the retained log gets a fresh snapshot instead. Ends with `Removed` when the draft is deleted.",
  input: Schema.Struct({ draftId: DraftId, after: Schema.optionalKey(Count), session: Schema.optionalKey(CursorSession) }),
  output: DraftEvent,
  error: Schema.Union([DraftNotFound, DraftStorageFailure]),
  // A reload restarts from the last seq and re-sends the snapshot, so new contributions apply without replaying.
  onGenerationChange: 'restart',
  resume: {
    // A cursor is ephemeral: it carries no log position, so it leaves the resume cursor where it was.
    cursor: event => (event._tag === 'Snapshot' || event._tag === 'Updated' ? String(event.seq) : undefined),
    from: (input, cursor) => ({ ...input, after: Number(cursor) }),
  },
})

/** Characters a write id holds: the page makes one per write, so a retried write is told from a new one. */
const KeptWrite = Schema.String.check(Schema.isBetweenLength(1, 64))

/** Why a kept draft is empty: its words were sent, the person deleted them, or they moved into the thread's shared draft. */
const KeptEmptied = Schema.Literals(['sent', 'deleted', 'moved'])

/**
 * What one person has typed in a thread's composer and not sent, as the server keeps it for all their devices. Private:
 * only its owner reads it. `seq` counts its changes and stays after the draft is emptied, so a device that was away
 * tells "sent meanwhile" from "never typed"; 0 when nothing was ever kept.
 */
export const KeptDraft = Schema.Struct({
  thread: Schema.String,
  text: Schema.String,
  seq: Count,
  /** The write that left this text, null when the server emptied it (a send) or nothing was kept. */
  write: Schema.NullOr(Schema.String),
  emptied: Schema.NullOr(KeptEmptied),
  updatedAt: Millis,
})
export type KeptDraft = typeof KeptDraft.Type

const KeptThread = Schema.String.check(Schema.isBetweenLength(1, 512)).annotate({ description: 'Thread id whose composer the draft belongs to.' })

export const draftsKept = defineOperation({
  id: 'drafts.kept',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    "Read the caller's own unsent text in one thread's composer, as it is kept for all their devices: the text, how many times it changed (`seq`) and, when it is empty, why (`sent`, `deleted` or `moved` into the thread's shared draft). Nobody else's draft can be read. Read-only.",
  input: Schema.Struct({ thread: KeptThread }),
  output: KeptDraft,
  error: DraftStorageFailure,
})

export const draftsKeep = defineOperation({
  id: 'drafts.keep',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    "Keep the caller's own unsent text of one thread's composer for all their devices. Runs only when the user typed it or asked. `base` is the `seq` the text was edited from: when another device changed the draft since, nothing is written and `kept: false` answers the current draft to merge with. `write` names this write, so a retry of one that already landed answers `kept: true`. An empty `text` says why in `emptied` (`deleted` by default). Reversible: keep the earlier text again.",
  input: Schema.Struct({
    thread: KeptThread,
    text: Schema.String.check(Schema.isMaxLength(maxDraftCharacters)),
    base: Count,
    write: KeptWrite,
    emptied: Schema.optionalKey(Schema.Literals(['deleted', 'moved'])),
  }),
  output: Schema.Struct({ kept: Schema.Boolean, draft: KeptDraft }),
  error: DraftStorageFailure,
})

export const draftsKeptWatch = defineOperation({
  id: 'drafts.keptWatch',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    "Follow the caller's own unsent text in one thread's composer: the draft as it is kept now, then again each time another device of theirs, or a send, changes it. Nobody else's draft is ever sent.",
  input: Schema.Struct({ thread: KeptThread }),
  output: KeptDraft,
  error: DraftStorageFailure,
  // The first element is always the whole draft, so a restart loses nothing.
  onGenerationChange: 'restart',
})

export const operations = [
  draftsList,
  draftsGet,
  draftsCreate,
  draftsOpen,
  draftsCursor,
  draftsUpdate,
  draftsAppend,
  draftsClaim,
  draftsSnapshot,
  draftsRemove,
  draftsWatch,
  draftsKept,
  draftsKeep,
  draftsKeptWatch,
]

/** The co-typing extension's schema, here so a terminal transcript in the bootstrap core reads it without loading drafts' runtime. */
export { DraftCoauthor, DraftCoauthorParts, DraftCoauthors, draftCoauthorsKind } from './coauthors.ts'
