import { defineOperation } from '@notrecode/kernel/operation'
import { ThreadNotFound, ThreadsInvalidCursor, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { FsFailure, PathOutsideWorkspace } from '@notrecode/tools-core/contracts'
import { Schema } from 'effect'

const Millis = Schema.Int
const Bytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The URI scheme message parts and model requests use to point at a stored artifact: `artifact:sha256:<hex>`. */
export const artifactScheme = 'artifact:'

/** `sha256:<64 hex>`: the digest of the bytes, so the same content always has the same id. */
export const ArtifactId = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/))
export type ArtifactId = typeof ArtifactId.Type

export const artifactUri = (id: string): string => `${artifactScheme}${id}`
/** The artifact id inside an `artifact:` URI, or `undefined` for any other URI. */
export const artifactIdOf = (uri: string): string | undefined => {
  if (!uri.startsWith(artifactScheme)) return undefined
  const id = uri.slice(artifactScheme.length)
  return Schema.is(ArtifactId)(id) ? id : undefined
}

export const Artifact = Schema.Struct({
  id: ArtifactId,
  /** `artifact:<id>`: what an `AttachmentRef` part stores. */
  uri: Schema.String,
  /** Sniffed from the bytes when they carry a known signature, else the declared type, else from the name. */
  mediaType: Schema.String,
  size: Bytes,
  name: Schema.NullOr(Schema.String),
  createdAt: Millis,
  createdBy: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  /** The thread the artifact was attached to or produced in, when known. */
  thread: Schema.NullOr(Schema.String),
  /** Pinned artifacts (message attachments) never expire; `artifacts.remove` deletes them. */
  pinned: Schema.Boolean,
  /** When `artifacts.prune` may delete it; null while pinned. */
  expiresAt: Schema.NullOr(Millis),
})
export type Artifact = typeof Artifact.Type

/** A short-lived capability to read one artifact's bytes without sending them through the caller (`GET <path>`). */
export const ReadHandle = Schema.Struct({
  token: Schema.String,
  /** Path on the server that serves the bytes: `/artifacts/<id>?token=<token>`. */
  path: Schema.String,
  expiresAt: Millis,
})
export type ReadHandle = typeof ReadHandle.Type

export class ArtifactNotFound extends Schema.TaggedError<ArtifactNotFound>()('ArtifactNotFound', {
  id: Schema.String,
  hint: Schema.String,
}) {}

export class ArtifactRejected extends Schema.TaggedError<ArtifactRejected>()('ArtifactRejected', {
  reason: Schema.Literals(['too-large', 'store-full', 'invalid-source', 'unreadable', 'fetch-failed', 'blocked-url', 'blocked-path', 'secret']),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ArtifactStorageFailure extends Schema.TaggedError<ArtifactStorageFailure>()('ArtifactStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ArtifactHandleInvalid extends Schema.TaggedError<ArtifactHandleInvalid>()('ArtifactHandleInvalid', {
  hint: Schema.String,
}) {}

/** Show in Finder cannot run: the caller is not this machine's owner, the store keeps no file, or no file manager answered. */
export class ArtifactRevealRefused extends Schema.TaggedError<ArtifactRevealRefused>()('ArtifactRevealRefused', {
  reason: Schema.Literals(['remote-caller', 'no-local-file', 'no-file-manager']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The id cannot name one artifact: shorter than the prefix `artifacts.list` prints, or a prefix several artifacts
 * share. `artifacts.get` and `artifacts.remove` accept the first 8+ characters of an artifact id.
 */
export class ArtifactIdInvalid extends Schema.TaggedError<ArtifactIdInvalid>()('ArtifactIdInvalid', {
  /** What the caller passed, trimmed. */
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  /** The artifacts the prefix matches, newest first; empty when the prefix is too short to look one up. */
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

const ArtifactAddress = Schema.String.annotate({
  description: 'The full artifact id, or any unique prefix of at least 8 characters that `notre artifacts list` prints.',
})

/** Names one file sent in parts: chosen by the sender, and held for that sender only. */
const UploadId = Schema.String.check(Schema.isPattern(/^[\w-]{8,64}$/))

/** Exactly one source: a file path on the server, an http(s) URL the server fetches, base64 (or a data: URL), text, or an upload sent in parts. */
export const ArtifactPutInput = Schema.Struct({
  path: Schema.optionalKey(Schema.NonEmptyString),
  url: Schema.optionalKey(Schema.NonEmptyString),
  base64: Schema.optionalKey(Schema.NonEmptyString),
  text: Schema.optionalKey(Schema.String).annotate({
    description:
      'The file\'s text; HTML for a page the person sees as a card. A page can keep what people set in it: after a reload, on their other devices, and you can read it later. Give it a name in its head, `<meta name="notre-page" content="lisbon-may-packing">`: a short name that says what the page is about. Then call `notre.state.on(values => draw(values))` once. It is called with the saved values (an object, empty the first time) and again after every change, also one made on another device, so draw everything from it. Save with `notre.state.set(\'done/passport\', true)`; only after that first call. Save at every change, each typed letter too, straight from the event: only the newest value is sent, so the page needs no timer. Name the keys in the words a person reads once, next to `on`: `notre.state.labels({ "done/passport": "Passport done" })`, so a notice reads Passport done off, never a raw key; a key with no label reads as itself. Use one key per item, never one key for a list. A key says which item it is, not its position and not its wording. When you change a page later, send the whole page again with the same name and `data-continues` beside it, `<meta name="notre-page" content="lisbon-may-packing" data-continues>`: only then it goes on with the values saved so far. When they want another one besides and keep the first, make a second page with a name of its own, without that word, and leave the first as it is. Keep the key of every item that is still on a changed page, also when its text changes. A saved value keeps its meaning too: when what it stands for changes, its unit or its scale for example, give it a new key. To carry the old value over, read the old key and convert it while you draw, or save the result under the new key only: saved under the old key, it would be converted again at the next opening. For a vote or a name that each person gives, save it as `notre.state.set(\'me/vote\', \'b\')`: the page then reads its own value as `me/vote` again, and the values of the others as `person/<id>/vote`, so a count reads every `person/` key. Keep `me/` for values of the person who looks at the page; never write a key of another person. To hand the person a message they may send you, call `notre.compose(text)` from a button click: the card shows the text under the page with a Put in the composer button, the person decides, and nothing is sent or told back to the page. For a long page, tell where the person is so that somebody who follows them into the page sees the same part: give the parts that matter a `data-anchor` name (`<h2 data-anchor="pricing">`), and in a scroll handler call `notre.place({ item: \'pricing\', offset })` with the name of the part on screen and how far down it the person is, from 0 at its top to 1 at its end. Without an item, `offset` alone is how far down the whole page is. The page is scrolled to the same place for them, and their own scroll or key press in it ends their following.',
  }),
  upload: Schema.optionalKey(UploadId).annotate({ description: 'The id of a file the same caller just sent with `artifacts.putPart`; not for agents.' }),
  name: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(255))),
  /** Used when the bytes carry no known signature. */
  mediaType: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.+-]+\/[\w.+-]+$/))),
  thread: Schema.optionalKey(Schema.String),
  /** Keep until removed. Default false: the artifact expires after the configured retention. */
  pinned: Schema.optionalKey(Schema.Boolean),
  /**
   * Keep the artifact while this holder holds it (`run:<runId>`: a run record's prompt text), instead of its own
   * retention: it is deleted once its last holder is released (the run pruned) unless pinned or kept by its own expiry.
   */
  holder: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z]+:.+$/))),
  /** Expire after this many seconds instead of the configured retention. */
  ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 315_360_000 }))),
})
export type ArtifactPutInput = typeof ArtifactPutInput.Type

export const artifactsPut = defineOperation({
  id: 'artifacts.put',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Store a file as a content-addressed artifact from exactly one of `path` (read on the server; refused for remote callers, and limited to the workspace for agents), `url` (fetched by the server; public addresses only), `base64` or `text`; returns its id and `artifact:` URI. Storing the same bytes again returns the same artifact. To show the person instead of telling them — charts, mockups, tables, diagrams — store `text` with `mediaType: "text/html"` (self-contained: inline every style, script and image as data:, no network) and `thread`: the web timeline draws it as a sandboxed card whose CSS can read the page theme as `--notre-color-bg`, `--notre-color-bg-raised`, `--notre-color-bg-muted`, `--notre-color-fg`, `--notre-color-fg-muted`, `--notre-color-border`, `--notre-color-border-strong`, `--notre-color-accent`, `--notre-color-accent-subtle`, `--notre-color-success`, `--notre-color-warning`, `--notre-color-danger`, `--notre-font-sans` and `--notre-font-mono`; leave the page background to the theme, and a page can keep what people set in it: see `text`. `"text/vnd.mermaid"` draws a diagram instead. To show a picture or video already on disk, name each one in your message by its absolute path (`![shot](/abs/path/shot.png)`), never a bare file name: it is copied for every page; a bare name is only guessed, under the folder of the last absolute path before it. Runs only when the person asked, to show the person a page or diagram that explains the work, or to keep a file a tool produced (a screenshot).',
  input: ArtifactPutInput,
  output: Schema.Struct({
    ...Artifact.fields,
    notice: Schema.optionalKey(Schema.String).annotate({
      description: 'What the caller should know about what was stored, for example the name a page got.',
    }),
  }),
  error: Schema.Union([ArtifactRejected, ArtifactStorageFailure]),
})

/** One file to hand over: a file on disk, or text the caller just wrote and names. */
const DeliverInputFile = Schema.Struct({
  path: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'A file in the workspace. Give this or `text`.' }),
  text: Schema.optionalKey(Schema.String).annotate({ description: 'The whole content of a text file that is not on disk; `name` is then required.' }),
  name: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(255), Schema.isPattern(/^[^/\\]+$/u))).annotate({
    description: "The file name to save it under, with its extension and no folder. Default: the path's own name.",
  }),
  note: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))).annotate({
    description: 'One short line that says what the file is, shown under its name.',
  }),
})
export type DeliverInputFile = typeof DeliverInputFile.Type

/** One delivered file, under the name and type of this delivery: the store keeps one row per content, whoever stored it first. */
export const DeliveredFile = Schema.Struct({
  id: ArtifactId,
  uri: Schema.String,
  name: Schema.String,
  mediaType: Schema.String,
  size: Bytes,
  note: Schema.NullOr(Schema.String),
  /** The path the caller named, so a reader sees where the file came from; null for text. */
  source: Schema.NullOr(Schema.String),
})
export type DeliveredFile = typeof DeliveredFile.Type

export const artifactsDeliver = defineOperation({
  id: 'artifacts.deliver',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Hand one to ten files to the person reading the thread: each shows in the thread as a card with a Download button and, for Markdown, pages, images, PDF, text and code, a preview that opens beside the thread. Give each file as a workspace `path`, or as `text` with a `name`. It copies the files as they are now, so call it once each file is finished, and again after a change. Every file is checked before any is stored: a missing one, one too large, or one that looks like a credential refuses the whole call and names each problem. Runs only when the person asked for a file, or to hand over a file the work was meant to produce; never for the source files a code change touches.',
  input: Schema.Struct({
    files: Schema.Array(DeliverInputFile).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'The thread the files belong to. Default: the calling thread.' }),
  }),
  output: Schema.Struct({ files: Schema.Array(DeliveredFile) }),
  error: Schema.Union([ArtifactRejected, ArtifactStorageFailure]),
})

export const artifactsPutPart = defineOperation({
  id: 'artifacts.putPart',
  kind: 'mutation',
  exposure: ['default'],
  // A part sent again after a dropped connection changes nothing.
  idempotent: true,
  description:
    'Send one part of a file too large for one request, in order from byte 0; `artifacts.put { upload }` then stores the whole. The server holds the parts in memory for the caller that sent them, and drops an upload left waiting for two minutes; an empty part keeps one waiting, or drops it at byte 0. Runs only when a caller uploads such a file.',
  input: Schema.Struct({
    upload: UploadId,
    offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'The byte this part starts at: how many bytes were sent before it.' }),
    base64: Schema.String.annotate({
      description: 'The bytes. Empty adds nothing: at the byte the upload has reached it keeps the upload waiting, at byte 0 it drops the upload.',
    }),
  }),
  output: Schema.Struct({ upload: UploadId, received: Bytes }),
  error: ArtifactRejected,
})

export const artifactsGet = defineOperation({
  id: 'artifacts.get',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'Metadata of one artifact and a short-lived read handle. The bytes are included only when asked: `include: "text"` (UTF-8, `maxChars` characters from `offset`), `include: "base64"`, or `include: "thumbnail"` (an image at most 256 px a side as WebP, base64; `thumbnail` says what was sent).',
  input: Schema.Struct({
    id: ArtifactAddress,
    include: Schema.optionalKey(Schema.Literals(['none', 'text', 'base64', 'thumbnail'])),
    maxChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }))),
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: 'With `include: "text"`: the character to start at, to read on past a clipped text. Default 0.',
    }),
  }),
  output: Schema.Struct({
    artifact: Artifact,
    handle: ReadHandle,
    text: Schema.NullOr(Schema.String),
    /** True when text follows past `offset + maxChars`. */
    truncated: Schema.Boolean,
    base64: Schema.NullOr(Schema.String),
    /**
     * With `include: "thumbnail"`: the media type and pixel size of the bytes in `base64`. When the server cannot resize
     * (no image library on this platform, or bytes it cannot decode) `base64` is the original and `hint` says why.
     */
    thumbnail: Schema.NullOr(
      Schema.Struct({
        mediaType: Schema.String,
        width: Schema.NullOr(Schema.Int),
        height: Schema.NullOr(Schema.Int),
        hint: Schema.NullOr(Schema.String),
      }),
    ),
  }),
  error: Schema.Union([ArtifactNotFound, ArtifactIdInvalid, ArtifactStorageFailure]),
})

export const artifactsMaterialize = defineOperation({
  id: 'artifacts.materialize',
  kind: 'mutation',
  description:
    'Writes the bytes of one stored artifact into the calling thread workspace under `.notrecode/uploads/<hash>-<name>` (with its own `.gitignore`) and returns the workspace-relative path so shell and file tools reach the same file. The path is resolved by the tools-core workspace resolver. Runs only when a call names the artifact; `artifacts.materializeUploads` (off by default) also writes the uploads a model call carries.',
  input: Schema.Struct({ artifactId: ArtifactId, name: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ path: Schema.String, bytes: Bytes }),
  error: Schema.Union([ArtifactNotFound, ArtifactStorageFailure, PathOutsideWorkspace, FsFailure]),
})

export const artifactsList = defineOperation({
  id: 'artifacts.list',
  kind: 'query',
  exposure: ['default'],
  description:
    "One page of stored artifacts, newest first; `thread` narrows to one thread, `kind` to images, Markdown notes, HTML pages or other files, and `query` to names or media types containing the text. `cursor` is the previous page's `next`.",
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.String),
    kind: Schema.optionalKey(Schema.Literals(['image', 'markdown', 'page', 'file'])).annotate({
      description: 'Keep only files of this kind: image, markdown, page (HTML) or file (everything else).',
    }),
    query: Schema.optionalKey(Schema.String).annotate({ description: 'Keep only files whose name or media type contains this text, case-insensitive.' }),
    storedOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: "With `thread`: only files stored in that thread, without the ones its messages name. It reads none of the thread's messages.",
    }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    cursor: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({
    artifacts: Schema.Array(Artifact),
    next: Schema.NullOr(Schema.String),
    totalBytes: Bytes,
  }),
  error: ArtifactStorageFailure,
})

/** The holder of a visual review still waiting for its person: `review:<questionId>`. While it holds a file, nothing deletes it. */
export const openReviewPrefix = 'review:'

/** A visual review nobody has answered yet shows the file, so deleting it would leave the person nothing to look at. */
export class ArtifactUnderReview extends Schema.TaggedError<ArtifactUnderReview>()('ArtifactUnderReview', {
  id: ArtifactId,
  /** The question ids of the open reviews that hold it. */
  reviews: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const artifactsRemove = defineOperation({
  id: 'artifacts.remove',
  kind: 'mutation',
  asksAs: 'deletes a file for good',
  description:
    'Delete one artifact and its bytes; messages that point at it then show it as missing. Refused while a visual review waiting for an answer shows it. Cannot be undone: requires `confirm: true` and runs only when the person asked.',
  input: Schema.Struct({ id: ArtifactAddress, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Artifact }),
  error: Schema.Union([ArtifactNotFound, ArtifactIdInvalid, ArtifactUnderReview, ArtifactStorageFailure]),
})

export const artifactsPrune = defineOperation({
  id: 'artifacts.prune',
  kind: 'mutation',
  asksAs: 'deletes files for good',
  description:
    'Preview expired candidates and their references. With confirm: true, delete every unpinned artifact past its expiry (message attachments are pinned and stay, and so does every picture, recording, page, report, patch and data file: delete one with artifacts.remove). Also runs when the plugin starts. Cannot be undone: requires `confirm: true` and runs only when the person asked.',
  input: Schema.Struct({ confirm: Schema.optionalKey(Schema.Literal(true)) }),
  output: Schema.Struct({
    removed: Schema.Int,
    freedBytes: Bytes,
    preview: Schema.optionalKey(Schema.Array(Schema.Struct({ id: ArtifactId, bytes: Bytes, references: Schema.Array(Schema.String) }))),
  }),
  error: ArtifactStorageFailure,
})

/** What `artifacts.put { holder }` accepts: `run:<runId>`, `space:<pageId>`. */
export const Holder = Schema.String.check(Schema.isPattern(/^[a-z]+:.+$/))

export const artifactsRelease = defineOperation({
  id: 'artifacts.release',
  kind: 'mutation',
  description:
    'Drop every hold one holder keeps and delete the files nothing else holds (`space:<pageId>` when a page is deleted, `run:<runId>` when a run is pruned). A file another holder keeps, a pinned one, a picture, recording, page, report, patch or data file, or one still inside its own retention stays. Cannot be undone: requires `confirm: true` and runs only when the person asked.',
  input: Schema.Struct({
    holder: Holder.annotate({ description: 'The holder whose holds to drop, as `artifacts.list` prints it: `space:<pageId>` or `run:<runId>`.' }),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ holder: Schema.String, removed: Schema.Int, freedBytes: Bytes }),
  error: ArtifactStorageFailure,
})

export const artifactsHold = defineOperation({
  id: 'artifacts.hold',
  kind: 'mutation',
  description:
    'Keep files already stored for one more holder, until `artifacts.release` drops it: no clean-up deletes them meanwhile. A `review:<questionId>` holder also refuses `artifacts.remove`. Holds all of them or, when one is not stored, none. Runs only when a plugin or the person asked.',
  input: Schema.Struct({
    holder: Holder.annotate({ description: 'Who keeps them: `review:<questionId>` for a visual review.' }),
    ids: Schema.Array(ArtifactAddress).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
  output: Schema.Struct({ holder: Schema.String, ids: Schema.Array(ArtifactId) }),
  error: Schema.Union([ArtifactNotFound, ArtifactIdInvalid, ArtifactStorageFailure]),
})

export const artifactsReveal = defineOperation({
  id: 'artifacts.reveal',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Show one artifact's file in the file manager of the machine notrecode runs on (Finder on macOS, its folder on Linux, Explorer on Windows). Only the installation's owner may run it, and only with the filesystem store; it opens a window on the server's desktop and changes nothing. Runs only when the person asked.",
  input: Schema.Struct({ id: ArtifactAddress }),
  output: Schema.Struct({ id: ArtifactId, path: Schema.String }),
  error: Schema.Union([ArtifactNotFound, ArtifactIdInvalid, ArtifactRevealRefused, ArtifactStorageFailure]),
})

/** Redeems a read handle: what the HTTP route (`GET /artifacts/<id>?token=`) calls. Callers use `artifacts.get` instead. */
export const artifactsOpen = defineOperation({
  id: 'artifacts.open',
  kind: 'query',
  description:
    'Read the bytes a read handle from artifacts.get grants, while it is valid. `size: "preview"` answers a large still picture as a copy of at most 1440 px a side, where the server can resize.',
  input: Schema.Struct({ id: Schema.String, token: Schema.String, size: Schema.optionalKey(Schema.Literals(['preview'])) }),
  /** `mediaType`: what `bytes` are, which for a preview may differ from the stored file's own type. */
  output: Schema.Struct({ artifact: Artifact, bytes: Schema.Uint8Array, mediaType: Schema.String }),
  error: Schema.Union([ArtifactNotFound, ArtifactHandleInvalid, ArtifactStorageFailure]),
})

/** What a media item is: a picture, a picture that looks like a screen capture, a page or diagram card, or any other file. */
export const MediaKind = Schema.Literals(['image', 'screenshot', 'card', 'file'])
export type MediaKind = typeof MediaKind.Type

/** Who sent it, as a filter: the people in the thread, or the agents and other automatic senders working in it. */
export const MediaSender = Schema.Literals(['person', 'agent'])
export type MediaSender = typeof MediaSender.Type

/**
 * One picture, card or file a message carries or names: an attachment, a file a tool stored (an `artifacts.put` result
 * in the message), or an image the text only names (a Markdown link, a code span, a bare path or URL).
 */
export const MediaItem = Schema.Struct({
  /** `<messageId>:<n>`: stable while the message is, so a link can name the open item. */
  id: Schema.String,
  thread: Schema.String,
  threadTitle: Schema.String,
  messageId: Schema.String,
  seq: Schema.Int,
  /** The turn the message belongs to: the number of person messages up to it, from 1 (0 before the first or while earlier messages remain unread). */
  turn: Schema.Int,
  at: Millis,
  sender: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  kind: MediaKind,
  source: Schema.Literals(['attachment', 'stored', 'named']),
  /** `artifact:sha256:…`, a workspace path, or an http(s) URL. */
  uri: Schema.String,
  name: Schema.String,
  mediaType: Schema.NullOr(Schema.String),
  /** Pixel size read from the image header, when the store holds the bytes; null for a path or URL. */
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  /** A short-lived read handle path for a stored file, the URL itself for an http(s) image; null for a workspace path. */
  src: Schema.NullOr(Schema.String),
  /** A message carrying exactly two images, or images named before/after: which side this one is. */
  pair: Schema.NullOr(Schema.Literals(['before', 'after'])),
})
export type MediaItem = typeof MediaItem.Type

export const MediaInput = Schema.Struct({
  folder: Schema.optionalKey(Schema.Boolean).annotate({ description: "List pictures and pages in this thread's .tmp folder, using its file permissions." }),
  thread: Schema.optionalKey(Schema.String).annotate({ description: 'One thread id, as `notre threads list` prints it; omit for every thread.' }),
  kinds: Schema.optionalKey(Schema.Array(MediaKind)).annotate({ description: 'Keep only these kinds: image, screenshot, card, file. Omit for all.' }),
  sender: Schema.optionalKey(MediaSender).annotate({ description: 'Keep only what people (`person`) or agents (`agent`) sent. Omit for both.' }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 }))).annotate({
    description: 'How many items one page holds. Default 500.',
  }),
  cursor: Schema.optionalKey(Schema.String).annotate({ description: 'Continue with `next` even after an empty page. Omit for the newest page.' }),
})
export type MediaInput = typeof MediaInput.Type

export const artifactsMedia = defineOperation({
  id: 'artifacts.media',
  kind: 'query',
  exposure: ['default'],
  description:
    "Every picture, page card and file one thread's messages carry or name, or every thread's with no `thread`, newest first: attachments, files a tool stored or delivered (an `artifacts.put` or `artifacts.deliver` result), and images the text only names (a Markdown link, a code span, a path or URL). Each says who sent it, the turn and the time, and carries a read handle path for stored files. Messages are read through `messages.list`, so the caller sees only threads it may read, with its redaction applied.",
  input: MediaInput,
  output: Schema.Struct({
    folderPaths: Schema.optionalKey(Schema.Array(Schema.String)),
    items: Schema.Array(MediaItem),
    next: Schema.NullOr(Schema.String),
    /** How many threads were read: every thread the caller may read, up to the bound, or the one asked for. */
    threads: Schema.Int,
  }),
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadsInvalidCursor, ArtifactStorageFailure]),
})

/** A path a posted message names that `artifacts.copyNamed` did not copy: why, and what to do instead. */
export class ArtifactNamedUnread extends Schema.TaggedError<ArtifactNamedUnread>()('ArtifactNamedUnread', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const artifactsCopyNamed = defineOperation({
  id: 'artifacts.copyNamed',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Copy a picture or video an agent's posted message names by path (a bare name sits under the folder the message names before it) into the store, pinned to the thread, and return the stored file. Reads only a path that message names, under the same rules as the copy made when a message is posted. Runs only when the page shows a picture of a message posted before that copy ran, or the person asked.",
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread the message was posted in.' }),
    seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The seq of the message that names the path.' }),
    named: Schema.NonEmptyString.annotate({ description: 'The path as the message writes it.' }),
  }),
  output: Schema.Struct({ uri: Schema.String, mediaType: Schema.String, name: Schema.String, size: Bytes }),
  error: Schema.Union([ArtifactNamedUnread, ArtifactStorageFailure]),
})

/** What a page reported: a script error, a promise nobody caught, or a load its frame blocked. */
export const PageErrorKind = Schema.Literals(['error', 'rejection', 'blocked'])
export type PageErrorKind = typeof PageErrorKind.Type

/** How much of one report is kept and told: the frame cuts it there, and the server keeps no more. */
export const pageErrorChars = 300

const PageAt = {
  thread: Schema.NonEmptyString.annotate({ description: 'The thread the page was posted in.' }),
  artifact: ArtifactId.annotate({ description: 'The stored page, as its card names it.' }),
}

/** One kind of report of a page today: how often it came and its text, as the page wrote it. */
export const PageErrorLine = Schema.Struct({
  kind: PageErrorKind,
  text: Schema.String.check(Schema.isMaxLength(pageErrorChars)),
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export type PageErrorLine = typeof PageErrorLine.Type

/** Today's reports of one page: how many different ones, and the last few of them with how often each came, newest first. */
export const PageErrors = Schema.Struct({
  page: Schema.String,
  day: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lines: Schema.Array(PageErrorLine),
})
export type PageErrors = typeof PageErrors.Type

export const artifactsPageErrorsReport = defineOperation({
  id: 'artifacts.pageErrors.report',
  // The card's island calls it from the page: an operation the page's connection is not served takes the card out of its slot.
  exposure: ['default'],
  kind: 'mutation',
  description:
    "Count one error a page drawn in a card reported (a script error, a promise nobody caught, a load its frame blocked) under that page and today's date. The same report again, as each new open of the page sends it, adds to how often that one came, not to the count of different errors. Runs only when the frame the server serves reports it, never when the page asks; changes nothing else.",
  input: Schema.Struct({
    ...PageAt,
    kind: PageErrorKind,
    text: Schema.String.check(Schema.isMaxLength(pageErrorChars)).annotate({ description: 'The report as the page wrote it, cut short by the frame.' }),
  }),
  output: PageErrors,
  error: Schema.Union([ArtifactNotFound, ArtifactStorageFailure]),
  // Only the count changes: a write that names nothing would make every card read again, its frame reload and report again.
  invalidates: ['artifacts.pageErrors.get'],
})

export const artifactsPageErrorsGet = defineOperation({
  id: 'artifacts.pageErrors.get',
  exposure: ['default'],
  kind: 'query',
  description: 'What one page reported today: how many different errors, and the last few of them with how often each came, as the page wrote them. Read-only.',
  input: Schema.Struct(PageAt),
  output: PageErrors,
  error: ArtifactStorageFailure,
})

/** The page's reports could not be posted to its thread: the person may not post there, or the thread refused it. */
export class PageErrorsNotTold extends Schema.TaggedError<PageErrorsNotTold>()('PageErrorsNotTold', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const artifactsPageErrorsTell = defineOperation({
  id: 'artifacts.pageErrors.tell',
  exposure: ['default'],
  kind: 'mutation',
  personOnly: {
    step: "press Tell the agent under the page's card yourself",
    undo: "nothing to undo: it only posts the page's errors",
  },
  description:
    "Post what one page reported today to its thread as the person's message, the reports quoted as the page's own text, so the agent that wrote the page reads them. Runs only when the person presses Tell the agent under the page's card.",
  input: Schema.Struct(PageAt),
  output: Schema.Struct({ told: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  error: Schema.Union([PageErrorsNotTold, ArtifactStorageFailure]),
  // The message it posts reaches the timeline through the thread's own feed.
  invalidates: ['artifacts.pageErrors.get'],
})

export const operations = [
  artifactsPut,
  artifactsDeliver,
  artifactsPutPart,
  artifactsGet,
  artifactsMaterialize,
  artifactsList,
  artifactsRemove,
  artifactsPrune,
  artifactsRelease,
  artifactsHold,
  artifactsReveal,
  artifactsOpen,
  artifactsMedia,
  artifactsCopyNamed,
  artifactsPageErrorsReport,
  artifactsPageErrorsGet,
  artifactsPageErrorsTell,
] as const
