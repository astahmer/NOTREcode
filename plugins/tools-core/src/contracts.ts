import { type AnyOperation, defineOperation } from '@notrecode/kernel/operation'
import { ApprovalCycleMode, ApprovalPreset, approvalCycleSteps } from '@notrecode/runtime-contracts/approvals'
import { Effect, Option, Predicate, Schema } from 'effect'

const mutates = 'Mutates the workspace: runs only when the person asked for this change.'

const RelativePath = Schema.String.annotate({ description: 'Path relative to the workspace root (an absolute path inside the root is accepted).' })
/** A client's thread: the page carries none of its own, so it names the thread whose workspace it shows. */
const ClientThread = Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
  description: 'A thread whose workspace holds the path, for a caller without a thread of its own (the web page); an agent keeps its own.',
})
const LineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export class WorkspaceRootMissing extends Schema.TaggedError<WorkspaceRootMissing>()('WorkspaceRootMissing', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Choose a project folder for the thread with notre threads set-project <thread> <folder>, or run standalone commands from a project.'),
    ),
  ),
}) {}

export class PathOutsideWorkspace extends Schema.TaggedError<PathOutsideWorkspace>()('PathOutsideWorkspace', {
  path: Schema.String,
  root: Schema.String,
  hint: Schema.String,
  /** Where the path really leads, links followed: only for the owner, and only in what the page reads (`fs.readText`, `fs.readImage`). */
  real: Schema.optionalKey(Schema.String),
}) {}

export class FileNotFound extends Schema.TaggedError<FileNotFound>()('FileNotFound', {
  path: Schema.String,
  hint: Schema.String,
}) {}

export class NotAFile extends Schema.TaggedError<NotAFile>()('NotAFile', {
  path: Schema.String,
  hint: Schema.String,
}) {}

export class BinaryFile extends Schema.TaggedError<BinaryFile>()('BinaryFile', {
  path: Schema.String,
  hint: Schema.String,
}) {}

/** The file is not one of the image types `fs.readImage` serves. */
export class NotAnImage extends Schema.TaggedError<NotAnImage>()('NotAnImage', {
  path: Schema.String,
  hint: Schema.String,
}) {}

export class FileTooLarge extends Schema.TaggedError<FileTooLarge>()('FileTooLarge', {
  path: Schema.String,
  bytes: Count,
  limit: Count,
  hint: Schema.String,
}) {}

/** The file exists but this thread never read it, or it changed since: a blind overwrite would lose someone's work. */
export class FileNotRead extends Schema.TaggedError<FileNotRead>()('FileNotRead', {
  path: Schema.String,
  reason: Schema.Literals(['never-read', 'changed-since-read']),
  hint: Schema.String,
}) {}

export class FileExists extends Schema.TaggedError<FileExists>()('FileExists', {
  path: Schema.String,
  hint: Schema.String,
}) {}

export const AnchorCandidate = Schema.Struct({ line: LineNumber, text: Schema.String })
export type AnchorCandidate = typeof AnchorCandidate.Type

export class EditFailed extends Schema.TaggedError<EditFailed>()('EditFailed', {
  path: Schema.String,
  /** Zero-based index of the failing edit. */
  edit: Count,
  kind: Schema.Literals(['empty-old', 'missing', 'ambiguous']),
  /** Lines where an ambiguous anchor matched. */
  lines: Schema.Array(LineNumber),
  /** Real text near the anchor, so one retry can copy it instead of guessing. */
  candidates: Schema.Array(AnchorCandidate),
  hint: Schema.String,
}) {}

export class PatchFailed extends Schema.TaggedError<PatchFailed>()('PatchFailed', {
  path: Schema.NullOr(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class InvalidPattern extends Schema.TaggedError<InvalidPattern>()('InvalidPattern', {
  pattern: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class FsFailure extends Schema.TaggedError<FsFailure>()('FsFailure', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Show in Finder cannot run: the caller is not this machine's own user, or no file manager answered. */
export class RevealRefused extends Schema.TaggedError<RevealRefused>()('RevealRefused', {
  reason: Schema.Literals(['remote-caller', 'no-file-manager']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * Opening a path on the machine was refused: the caller is not the installation's owner, the path is relative, or the
 * tools' guard keeps it closed (a hidden folder at the top of home or of a volume, a .env file).
 */
export class FsPathRefused extends Schema.TaggedError<FsPathRefused>()('FsPathRefused', {
  path: Schema.String,
  reason: Schema.Literals(['not-owner', 'secret', 'not-absolute']),
  hint: Schema.String,
}) {}

export class ShellFailure extends Schema.TaggedError<ShellFailure>()('ShellFailure', {
  command: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class JobNotFound extends Schema.TaggedError<JobNotFound>()('JobNotFound', {
  jobId: Schema.String,
  hint: Schema.String,
}) {}

/** Too many background shell jobs already run: wait for one or stop one before starting another. */
export class JobLimitReached extends Schema.TaggedError<JobLimitReached>()('JobLimitReached', {
  running: Count,
  limit: Count,
  hint: Schema.String,
}) {}

/** The command is over a configured per-command limit: the spawn was refused (or its queue wait ran out). */
export class CommandLimitReached extends Schema.TaggedError<CommandLimitReached>()('CommandLimitReached', {
  command: Schema.String,
  limit: Schema.String,
  max: Count,
  running: Count,
  reason: Schema.Literals(['limit', 'wait-timeout']),
  message: Schema.String,
  hint: Schema.String,
}) {}

const ReadError = Schema.Union([PathOutsideWorkspace, FileNotFound, NotAFile, BinaryFile, FileTooLarge, FsFailure])
const WriteError = Schema.Union([PathOutsideWorkspace, NotAFile, FileNotRead, FsFailure])
const EditError = Schema.Union([PathOutsideWorkspace, FileNotFound, NotAFile, BinaryFile, FileTooLarge, FileNotRead, EditFailed, FsFailure])
const PatchError = Schema.Union([PathOutsideWorkspace, FileNotFound, NotAFile, FileTooLarge, FileExists, PatchFailed, FsFailure])
const GlobError = Schema.Union([PathOutsideWorkspace, FileNotFound, FsFailure])
const ListError = Schema.Union([PathOutsideWorkspace, FileNotFound, NotAFile, FsFailure])
const GrepError = Schema.Union([PathOutsideWorkspace, FileNotFound, InvalidPattern, FsFailure])
const ShellError = Schema.Union([PathOutsideWorkspace, ShellFailure, FsFailure, JobLimitReached, CommandLimitReached])
const JobError = Schema.Union([JobNotFound])

export const workspaceRoot = defineOperation({
  id: 'workspace.root',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The workspace root of the calling thread: the folder the thread was started in when it names one, else the installation root. Every file and shell tool resolves paths against it and refuses paths outside it. A workspace plugin (per-thread JJ workspaces) replaces the default.',
  input: Schema.Struct({}),
  output: Schema.Struct({ root: Schema.String }),
})

/**
 * The answer to give a thread that has no folder. `workspace.root` cannot name one for it and its contract has no error
 * channel — a caller that fell back to the installation root would write this thread's files into the checkout — so it
 * dies with `WorkspaceRootMissing`. A caller that has an answer of its own for such a thread (no directory on the card,
 * no instruction files, a refusal in words) passes it here; every other defect still surfaces.
 */
export const orNoFolder =
  <B, E2, R2>(answer: (missing: WorkspaceRootMissing) => Effect.Effect<B, E2, R2>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | B, E | E2, R | R2> =>
    Effect.catchDefect(self, defect => (Schema.is(WorkspaceRootMissing)(defect) ? answer(defect) : Effect.die(defect)))

export const workspaceReadRoots = defineOperation({
  id: 'workspace.readRoots',
  kind: 'query',
  description:
    'The explicitly configured folders a read may reach beyond the workspace root: fs.read, fs.readText, fs.readImage, fs.list and the readers built on them (an attached file) accept an absolute path inside one, so a file from another project shows in the thread. A hidden folder at the top of a read root (`~/.ssh`, `~/.config`) and any `.env` file stay closed. Writes, edits and the shell stay inside the workspace root.',
  input: Schema.Struct({}),
  output: Schema.Struct({ roots: Schema.Array(Schema.String) }),
})

export const fsRead = defineOperation({
  id: 'fs.read',
  kind: 'query',
  description:
    'Reads a text file as numbered lines (`N: text`). `offset` is the 1-based first line (negative counts from the end, -50 = last 50 lines), `limit` the line count. Long lines and large windows are shortened, and the output says how to read the rest. Refuses binary files. Reading records a receipt that fs.write and fs.edit require.',
  input: Schema.Struct({
    path: RelativePath,
    offset: Schema.optionalKey(Schema.Int),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  output: Schema.Struct({
    path: Schema.String,
    content: Schema.String,
    startLine: Count,
    endLine: Count,
    totalLines: Count,
    /** What was left out and how to read it; null when the whole requested window is shown. */
    note: Schema.NullOr(Schema.String),
  }),
  error: ReadError,
})

/** A commit by its whole id: never a revset, a branch or an option, so a read of the past names one frozen version. */
const CommitId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)).annotate({ description: 'A whole commit id.' })

/** The image types `fs.readImage` serves, by extension. */
export const ImageMediaType = Schema.Literals(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

const ImageReadError = Schema.Union([PathOutsideWorkspace, FileNotFound, NotAFile, NotAnImage, FileTooLarge, FsFailure])

export const fsReadImage = defineOperation({
  id: 'fs.readImage',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Reads one image file (PNG, JPEG, WebP or GIF) of the workspace as base64 with its media type, for a client to draw. `size: "preview"` answers a large picture as a smaller WebP copy where the artifacts plugin is on. `thread` reads in that thread’s workspace when the call carries no thread of its own. `revision` answers the file as that commit held it, also one deleted since, inside the workspace only. Refuses paths outside the workspace, other file types and files over the size limit. Read-only.',
  input: Schema.Struct({
    path: RelativePath,
    thread: Schema.optionalKey(ClientThread),
    size: Schema.optionalKey(Schema.Literals(['preview'])),
    revision: Schema.optionalKey(CommitId),
  }),
  output: Schema.Struct({ path: Schema.String, mediaType: ImageMediaType, bytes: Count, base64: Schema.String }),
  error: ImageReadError,
})

/**
 * The seam `fs.readImage` reads the past through: a file's bytes as a commit held them. `root` and `path` are what the
 * file tools already resolved inside the caller's workspace, so an implementation (the workspace plugin's git and jj)
 * decides no access; it is never exposed to a page or an agent.
 */
export const workspaceFileAt = defineOperation({
  id: 'workspace.fileAt',
  kind: 'query',
  description:
    'One file of a workspace as a commit held it, as base64: the seam `fs.readImage` with `revision` reads through. `root` is a resolved workspace root and `path` a path inside it. Refuses a file over `maxBytes` before reading it. Read-only.',
  input: Schema.Struct({ root: Schema.String, path: Schema.String, revision: CommitId, maxBytes: Count }),
  output: Schema.Struct({ bytes: Count, base64: Schema.String }),
  error: Schema.Union([FileNotFound, NotAFile, FileTooLarge, FsFailure]),
})

export const fsCheckImages = defineOperation({
  id: 'fs.checkImages',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Checks many image paths of the workspace at once, under the same rules as fs.readImage but without reading their bytes: each path answers the refusal fs.readImage would give, or null when it would draw. The web timeline marks the image links a thread names that cannot be read when the thread opens. Read-only.',
  input: Schema.Struct({
    paths: Schema.Array(RelativePath).check(Schema.isMaxLength(500)),
    thread: Schema.optionalKey(ClientThread),
  }),
  output: Schema.Struct({ images: Schema.Array(Schema.Struct({ path: Schema.String, problem: Schema.NullOr(ImageReadError) })) }),
  error: FsFailure,
})

export const Diagnostic = Schema.Struct({
  file: Schema.String,
  line: Schema.Int,
  col: Schema.Int,
  severity: Schema.Literals(['error', 'warning', 'info', 'hint']),
  message: Schema.String,
})
export type Diagnostic = typeof Diagnostic.Type

/**
 * Optional fields other plugins fill on file mutations (format-on-write, diagnostics), so the model sees them in the
 * tool result. Output schemas drop unknown keys, so they have to be declared here.
 */
const MutationFeedback = {
  formatted: Schema.optionalKey(Schema.Boolean),
  formatError: Schema.optionalKey(Schema.String),
  diagnostics: Schema.optionalKey(Schema.Array(Diagnostic)),
}

export const fsWrite = defineOperation({
  id: 'fs.write',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Creates or replaces a whole file, creating parent folders. Replacing an existing file requires reading it first with fs.read (or fs.readText) in this thread, and refuses a file changed since. \`thread\` writes in that thread’s workspace when the call carries no thread of its own (the web editor). ${mutates}`,
  input: Schema.Struct({ path: RelativePath, content: Schema.String, thread: Schema.optionalKey(ClientThread) }),
  output: Schema.Struct({ path: Schema.String, bytes: Count, created: Schema.Boolean, ...MutationFeedback }),
  error: WriteError,
})

export const Edit = Schema.Struct({
  old: Schema.String,
  new: Schema.String,
  replaceAll: Schema.optionalKey(Schema.Boolean),
})
export type Edit = typeof Edit.Type

export const fsEdit = defineOperation({
  id: 'fs.edit',
  kind: 'mutation',
  description: `Replaces literal text in a file read earlier in this thread. Edits apply in order and the file is written once. Each \`old\` must match exactly once unless \`replaceAll\` is true; when no exact match exists, whitespace runs are widened so a reindented or rewrapped block still matches. A missing or ambiguous anchor writes nothing and names candidate lines. ${mutates}`,
  input: Schema.Struct({ path: RelativePath, edits: Schema.Array(Edit).check(Schema.isMinLength(1)) }),
  output: Schema.Struct({
    path: Schema.String,
    /** Replacements that matched literally. */
    exact: Count,
    /** Replacements that matched only after whitespace widening: worth a diff look. */
    fuzzy: Count,
    ...MutationFeedback,
  }),
  error: EditError,
})

export const PatchChange = Schema.Struct({
  path: Schema.String,
  action: Schema.Literals(['add', 'update', 'delete']),
  movedTo: Schema.NullOr(Schema.String),
})
export type PatchChange = typeof PatchChange.Type

export const fsApplyPatch = defineOperation({
  id: 'fs.applyPatch',
  kind: 'mutation',
  description: `Applies a patch in the Codex apply_patch format: \`*** Begin Patch\`, then \`*** Add File: <path>\` (lines prefixed with +), \`*** Delete File: <path>\` or \`*** Update File: <path>\` (optional \`*** Move to: <path>\`, then hunks starting with \`@@\` holding context lines prefixed with a space, removals with -, additions with +), then \`*** End Patch\`. The whole patch is checked before anything is written. Deleting a file requires \`allowDelete: true\`. ${mutates}`,
  input: Schema.Struct({
    patch: Schema.String,
    allowDelete: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Required to apply `*** Delete File` hunks; never assumed.' }),
  }),
  output: Schema.Struct({ changes: Schema.Array(PatchChange), ...MutationFeedback }),
  error: PatchError,
})

export const fsGlob = defineOperation({
  id: 'fs.glob',
  kind: 'query',
  description:
    "Lists files whose workspace-relative path matches a glob (`**/*.ts`, `src/*.{ts,tsx}`); a pattern without `/` matches the file name at any depth. Skips .gitignore'd files and VCS directories. Sorted by path.",
  input: Schema.Struct({
    pattern: Schema.String,
    path: Schema.optionalKey(RelativePath.annotate({ description: 'Folder to search; defaults to the workspace root.' })),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  output: Schema.Struct({ paths: Schema.Array(Schema.String), total: Count, truncated: Schema.Boolean }),
  error: GlobError,
})

export const FsEntry = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(['file', 'directory', 'symlink', 'other']),
  /** Matched by a .gitignore (or a dependency folder): listed, as an editor's tree dims it, but never walked by a search. */
  ignored: Schema.Boolean,
})
export type FsEntry = typeof FsEntry.Type

export const fsList = defineOperation({
  id: 'fs.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Lists one folder of the workspace, one level deep, as a file tree shows it: folders first, then files, by name. Entries a .gitignore matches (and dependency folders) are listed with `ignored: true`; VCS metadata folders (.git, .jj) are left out. `thread` lists in that thread's workspace when the call carries no thread of its own. Read-only.",
  input: Schema.Struct({
    path: Schema.optionalKey(RelativePath.annotate({ description: 'Folder to list; defaults to the workspace root.' })),
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: 'Entries to skip, for the next page of a folder whose answer was `truncated`. Default 0.',
    }),
    thread: Schema.optionalKey(ClientThread),
  }),
  output: Schema.Struct({
    /** `/`-separated, relative to the root; `.` for the root itself. */
    path: Schema.String,
    entries: Schema.Array(FsEntry),
    total: Count,
    truncated: Schema.Boolean,
  }),
  error: ListError,
})

/** What `fs.watch` sends: `Ready` once the watcher is installed (a change after it is never missed), then each change. */
export const FsWatchEvent = Schema.Union([Schema.TaggedStruct('Ready', {}), Schema.TaggedStruct('Changed', {})])
export type FsWatchEvent = typeof FsWatchEvent.Type

export const fsWatch = defineOperation({
  id: 'fs.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    "Follows one file or one folder of the workspace for a client that shows it (the Files panel's live refresh): `Ready` once the watcher is installed, then `Changed` each time the file is written, replaced or removed, or an entry of the folder is added, changed or removed (one level, never recursive). A file is watched through its folder, so a save by rename still reports. `thread` watches in that thread's workspace when the call carries no thread of its own. Read-only.",
  input: Schema.Struct({
    path: Schema.optionalKey(RelativePath.annotate({ description: 'File or folder to follow; defaults to the workspace root.' })),
    thread: Schema.optionalKey(ClientThread),
  }),
  output: FsWatchEvent,
  error: ListError,
})

export const fsReadText = defineOperation({
  id: 'fs.readText',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Reads one whole text file of the workspace for a client to show or edit (the web file viewer): its text unnumbered, its size and when it last changed. Records the read receipt fs.write requires, for the caller only, so a later save refuses a file someone changed since. `thread` reads in that thread's workspace when the call carries no thread of its own. Refuses binary files and files over the size limit. Read-only.",
  input: Schema.Struct({ path: RelativePath, thread: Schema.optionalKey(ClientThread) }),
  output: Schema.Struct({
    path: Schema.String,
    text: Schema.String,
    bytes: Count,
    /** Epoch milliseconds of the last change on disk; null when the file system keeps none. */
    modifiedAt: Schema.NullOr(Schema.Number),
  }),
  error: ReadError,
})

/** One row of a folder opened anywhere on the machine: its absolute path, so a client asks for exactly what it shows. */
export const AnyEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  kind: FsEntry.fields.kind,
  /** The tools' guard keeps it closed (a .env file, a hidden folder at the top of home or of a volume): shown, never opened. */
  closed: Schema.Boolean,
})
export type AnyEntry = typeof AnyEntry.Type

/** What `fs.open` found at one path: a folder's entries, a text file's text, an image to draw, or a binary it will not read. */
const OpenedPathKind = Schema.Literals(['directory', 'text', 'image', 'binary'])

export const fsOpen = defineOperation({
  id: 'fs.open',
  kind: 'query',
  exposure: ['ui'],
  ownerOnly: true,
  description:
    "Opens any path on the machine notrecode runs on, for the owner alone (VS Code's Open File…, Finder's Go to Folder): a folder as its entries one level deep with the parent and home, a text file as its text, a PNG/JPEG/WebP/GIF as base64 to draw, any other file as `binary`. `~` is expanded against the server's home, and `thread` answers whether the path sits inside that thread's workspace (outside it, the panel is read-only). The tools' guard keeps .env files and the hidden folders at the top of home or of a volume closed. Never served to a guest, a share link or another credential. Read-only.",
  input: Schema.Struct({
    path: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)).annotate({
      description: 'An absolute path or a `~`/`~/…` path on the server.',
    }),
    thread: Schema.optionalKey(ClientThread),
  }),
  output: Schema.Struct({
    /** The absolute path that was opened, `~` expanded. */
    path: Schema.String,
    /** Whether the path sits inside the workspace of `thread` (or of the calling thread): only there may a panel edit it. */
    insideWorkspace: Schema.Boolean,
    kind: OpenedPathKind,
    /** The server's home folder, so a client can show `~`. */
    home: Schema.String,
    /** The folder's parent, or `null` at the file system root. */
    parent: Schema.NullOr(Schema.String),
    /** A folder's entries; empty for a file. */
    entries: Schema.Array(AnyEntry),
    truncated: Schema.Boolean,
    text: Schema.NullOr(Schema.String),
    mediaType: Schema.NullOr(ImageMediaType),
    base64: Schema.NullOr(Schema.String),
    bytes: Count,
    /** Epoch milliseconds of the last change on disk; null for a folder or when the file system keeps none. */
    modifiedAt: Schema.NullOr(Schema.Number),
  }),
  error: Schema.Union([FsPathRefused, FileNotFound, FileTooLarge, FsFailure]),
})

/**
 * Where browsing starts on the machine (`fs.open` then lists any of them): the server's home folder and every mounted
 * volume. Recent folders are the client's own, as VS Code's Open Recent is per profile; nothing is written to answer this.
 */
export const fsBrowseRoots = defineOperation({
  id: 'fs.browseRoots',
  kind: 'query',
  exposure: ['ui'],
  ownerOnly: true,
  description:
    "The places 'Browse…' starts from on the machine notrecode runs on: the server's home folder and every mounted volume (macOS /Volumes, Linux /media, /mnt, /run/media). The owner's alone. Read-only.",
  input: Schema.Struct({}),
  output: Schema.Struct({
    home: Schema.String,
    volumes: Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })),
  }),
  error: FsPathRefused,
})

/** A download link that no longer opens anything: it expired, or the server restarted since it was handed out. */
export class FsDownloadExpired extends Schema.TaggedError<FsDownloadExpired>()('FsDownloadExpired', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The path the download route serves under: `GET /plugins/tools-core/download/<name>?ticket=<ticket>`. */
export const fsDownloadRoute = { plugin: 'tools-core', path: 'download' } as const

/**
 * A link that downloads one file (an archive an answer names, a build output): the bytes travel over HTTP as a stream,
 * whatever their size, never through the page's connection as base64.
 */
export const fsDownload = defineOperation({
  id: 'fs.download',
  kind: 'query',
  exposure: ['ui'],
  description:
    "A short-lived link that downloads one file to the browser: `url` (`GET /plugins/tools-core/download/<name>?ticket=…`) streams the file's bytes, whatever their size, for a few minutes. A path inside the workspace of `thread` (or of the calling thread, or a read root) follows the file tools' read rules; an absolute or `~/…` path elsewhere on the machine is the owner's alone, as fs.open is. The tools' guard keeps .env files and the hidden folders at the top of home or of a volume closed. Read-only.",
  input: Schema.Struct({
    path: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)).annotate({
      description: 'A workspace path, or an absolute or `~/…` path on the server (the owner only).',
    }),
    thread: Schema.optionalKey(ClientThread),
  }),
  output: Schema.Struct({
    /** The file's own name, which the browser saves it under. */
    name: Schema.String,
    /** The absolute path the link reads. */
    path: Schema.String,
    bytes: Count,
    /** The link, relative to the server's origin. */
    url: Schema.String,
    /** Epoch milliseconds after which the link opens nothing. */
    expiresAt: Schema.Number,
  }),
  error: Schema.Union([PathOutsideWorkspace, FsPathRefused, FileNotFound, NotAFile, FsFailure]),
})

/** The bytes of a link `fs.download` handed out: what the download route streams. The ticket is the credential. */
export const fsDownloadBytes = defineOperation({
  id: 'fs.downloadBytes',
  kind: 'stream',
  description:
    'The bytes of one file a fs.download link names, in chunks, for the HTTP route that serves the link: the ticket in the input is the credential, so the route runs it without a session. An expired or unknown ticket is refused before any byte. Read-only.',
  input: Schema.Struct({ ticket: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)) }),
  output: Schema.Uint8Array,
  error: Schema.Union([FsDownloadExpired, FileNotFound, FsFailure]),
})

export const fsMentions = defineOperation({
  id: 'fs.mentions',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The workspace paths a composer's `@` completion offers for a typed query: a case-insensitive fuzzy match on the path, best match first (a contiguous or word-start match wins). Skips .gitignore'd files and VCS directories, as fs.glob does, and caps the list; an unmatched query is an empty list, never an error.",
  input: Schema.Struct({
    project: Schema.optionalKey(
      Schema.String.annotate({ description: 'Selected folder for a new thread on this machine. Only project-relative names are returned.' }),
    ),
    query: Schema.optionalKey(Schema.String.annotate({ description: 'What was typed after `@`; empty lists the first paths of the walk.' })),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    thread: Schema.optionalKey(ClientThread),
  }),
  output: Schema.Struct({ paths: Schema.Array(Schema.String), total: Count, truncated: Schema.Boolean }),
  error: GlobError,
})

export const fsReveal = defineOperation({
  id: 'fs.reveal',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Show one workspace file or folder in the file manager of the machine notrecode runs on (Finder on macOS, its folder on Linux, Explorer on Windows), as a file reference's Show in Finder does. Only the installation's own user may run it, and only for a path inside the workspace root; it opens a window on the server's screen and changes nothing. Runs only when the person asked.",
  input: Schema.Struct({ path: RelativePath, thread: Schema.optionalKey(ClientThread) }),
  output: Schema.Struct({ path: Schema.String.annotate({ description: 'The absolute path the file manager shows.' }) }),
  error: Schema.Union([RevealRefused, PathOutsideWorkspace, FileNotFound, FsFailure]),
})

const GrepMatch = Schema.Struct({ path: Schema.String, line: LineNumber, text: Schema.String })

export const fsGrep = defineOperation({
  id: 'fs.grep',
  kind: 'query',
  description:
    "Searches file contents with a JavaScript regular expression, line by line. `include` is one glob filter (`*.ts`, `src/**/*.tsx`). Skips .gitignore'd, binary and very large files. Matches are grouped by path in path order.",
  input: Schema.Struct({
    pattern: Schema.String,
    path: Schema.optionalKey(RelativePath.annotate({ description: 'Folder or file to search; defaults to the workspace root.' })),
    include: Schema.optionalKey(Schema.String),
    ignoreCase: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  output: Schema.Struct({ matches: Schema.Array(GrepMatch), total: Count, truncated: Schema.Boolean }),
  error: GrepError,
})

export const shellStatuses = ['running', 'exited', 'timedOut', 'killed', 'spawnFailed'] as const

const ShellOutput = Schema.Struct({
  status: Schema.Literals(shellStatuses),
  /** Null while running, after a timeout or a kill. */
  exitCode: Schema.NullOr(Schema.Int),
  stdout: Schema.String,
  stderr: Schema.String,
  /** Bytes dropped from the start of each stream: the tail is kept because errors and summaries come last. */
  stdoutDropped: Count,
  stderrDropped: Count,
})

export const ShellJob = Schema.Struct({ jobId: Schema.String, command: Schema.String, ...ShellOutput.fields })
export type ShellJob = typeof ShellJob.Type

export const ShellRunResult = Schema.Union([
  Schema.TaggedStruct('Completed', {
    ...ShellOutput.fields,
    /** How long the command ran, from its start to its end: what a terminal view says after the exit mark. */
    durationMs: Schema.optionalKey(Count),
  }),
  Schema.TaggedStruct('Started', { jobId: Schema.String }),
  Schema.TaggedStruct('Backgrounded', { jobId: Schema.String, ...ShellOutput.fields }),
])
export type ShellRunResult = typeof ShellRunResult.Type

export const shellEnvironment = defineOperation({
  id: 'shell.environment',
  kind: 'query',
  description: "The environment shell commands start from (before secrets are removed): this process's, or the attached terminal's for the current thread.",
  input: Schema.Struct({}),
  output: Schema.Struct({ env: Schema.Record(Schema.String, Schema.String) }),
})

export const shellRun = defineOperation({
  id: 'shell.run',
  kind: 'mutation',
  description: `Runs a shell command in the workspace (\`cwd\` relative to the root) with an environment stripped of secrets. Returns the exit code and the tail of stdout and stderr. A command past \`timeoutMs\` is stopped, unless \`onTimeout: "background"\` (or the \`shellTimedOutToBackground\` setting) keeps it running as a background command and returns its \`jobId\` and output so far. In an agent's turn a command still running after 30 s (the \`shellDetachAfterMs\` setting) becomes such a background command by itself unless \`onTimeout: "kill"\`: go on with other work, its end is posted to this thread, so do not poll or start it again. With \`background: true\` it returns its \`jobId\` at once: read it with \`shell.output\`, stop it with \`shell.kill\`. ${mutates}`,
  input: Schema.Struct({
    command: Schema.String,
    description: Schema.optionalKey(Schema.String).annotate({
      description: 'One short sentence saying why the command runs, in the person\'s words: a permission request shows it as the reason.',
    }),
    cwd: Schema.optionalKey(RelativePath),
    timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    background: Schema.optionalKey(Schema.Boolean),
    onTimeout: Schema.optionalKey(Schema.Literals(['kill', 'background'])).annotate({
      description:
        'What to do with a foreground command past `timeoutMs`: `kill` (default) ends it and returns timedOut; `background` leaves it running as a background command and returns Backgrounded with its `jobId` and output so far.',
    }),
  }),
  output: ShellRunResult,
  error: ShellError,
})

export const shellOutput = defineOperation({
  id: 'shell.output',
  kind: 'query',
  description:
    'Reads a background command started by shell.run: status, exit code and the tail of its output so far. `wait: true` blocks until the command ends or `timeoutMs` passes.',
  input: Schema.Struct({
    jobId: Schema.String,
    wait: Schema.optionalKey(Schema.Boolean),
    timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  output: ShellJob,
  error: JobError,
})

export const shellKill = defineOperation({
  id: 'shell.kill',
  kind: 'mutation',
  description: `Stops a background command and its process group, then returns its final output. Stopping an ended command returns it unchanged. ${mutates}`,
  input: Schema.Struct({ jobId: Schema.String }),
  output: ShellJob,
  error: JobError,
})

/** A background command as a list names it: its command on one line. */
const NamedJob = Schema.Struct({
  warning: Schema.optionalKey(Schema.String),
  jobId: Schema.String,
  name: Schema.String,
  startedAt: Schema.Number,
  /** The participant that started it: `agent:<id>`, or a person. */
  startedBy: Schema.String,
})

/** One that ended, and how. */
const EndedJob = Schema.Struct({ ...NamedJob.fields, endedAt: Schema.Number, status: Schema.Literals(shellStatuses), exitCode: Schema.NullOr(Schema.Int) })

export const shellThreadJobs = defineOperation({
  id: 'shell.threadJobs',
  kind: 'query',
  description:
    'The background commands of `shell.run` that still run: `own`, those the agent of this thread started, and `unattributed`, those started outside any thread. `ended` has those of this thread that ended since the server started. Commands of other threads are left out. Read-only.',
  input: Schema.Struct({ threadId: Schema.String, includeSessionCalls: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({
    own: Schema.Array(NamedJob),
    unattributed: Schema.Array(NamedJob),
    ended: Schema.Array(EndedJob),
    sessionCalls: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
})

export const shellEndThreadJobs = defineOperation({
  id: 'shell.endThreadJobs',
  kind: 'mutation',
  description: `Ends every background command the agent of this thread started, or only the one \`jobId\` names, with its process group, and names what it ended. A command another thread started, or nobody's, is left alone. Posts nothing on the thread: the caller says what ended. ${mutates}`,
  input: Schema.Struct({
    threadId: Schema.String,
    jobId: Schema.optionalKey(Schema.String).annotate({ description: 'End only this job; every other one goes on.' }),
  }),
  output: Schema.Struct({ ended: Schema.Array(NamedJob) }),
})

export const ShellGuardInput = Schema.Union([
  Schema.TaggedStruct('Claim', {
    command: Schema.String,
    key: Schema.String,
    /** The absolute directory the session runs the command in, when its hook says; a guard that needs it and lacks it refuses. */
    cwd: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('Release', { key: Schema.String }),
])
export type ShellGuardInput = typeof ShellGuardInput.Type

export const ShellGuardResult = Schema.Union([
  /** `held`: this answer took a spawn slot the caller gives back with `Release`; without one there is nothing to release. */
  Schema.TaggedStruct('Allowed', { held: Schema.Boolean }),
  Schema.TaggedStruct('Refused', { message: Schema.String, hint: Schema.String }),
])
export type ShellGuardResult = typeof ShellGuardResult.Type

export const shellGuard = defineOperation({
  id: 'shell.guard',
  kind: 'mutation',
  description:
    "Checks a command another agent's own shell tool is about to run (a launched Claude Code or Codex session) against the guards `shell.run` applies, without running it. `Claim` takes the command's spawn slot under `key` (the tool call id) or answers Refused with the reason and a recovery hint; `Release` gives the slot back once the command ended. A claim nobody releases expires after the longest shell timeout. Called only by the launched session's shell hook; runs only when the person asked that session to run the command.",
  input: ShellGuardInput,
  output: ShellGuardResult,
})

export const shellReadingProgram = defineOperation({
  id: 'shell.readingProgram',
  kind: 'mutation',
  description:
    "Writes the program an external CLI starts as its shell while the thread `threadId` only reads, and returns its path: every command it is given runs in the OS sandbox `shell.run` uses for such a thread. `cliFolder` is the folder the CLI keeps its own temporary files in, which those commands can read and not write. Fails where the machine has no such sandbox. Changes nothing outside NOTREcode's own folder. Runs only when the plugin that starts the CLI asks for it.",
  input: Schema.Struct({
    threadId: Schema.String,
    /** The real shell, an absolute path: the program takes its name, because a CLI reads the kind of shell from it. */
    shell: Schema.String,
  }),
  output: Schema.Struct({ program: Schema.String, cliFolder: Schema.String }),
  error: ShellFailure,
})

/**
 * `auto-review` asks no person before `decide.ask` reviews a call `ask` would park; `full-access` asks for nothing
 * anywhere, and `full-auto` is its older name.
 */
const approvalModes = ['ask', 'auto-edit', 'auto-review', 'full-auto', 'full-access'] as const
export const ApprovalMode = Schema.Literals(approvalModes)
export type ApprovalMode = typeof ApprovalMode.Type

export const isFullAccess = (mode: ApprovalMode) => mode === 'full-access' || mode === 'full-auto'

const ModeScope = Schema.Struct({
  project: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.String),
})

export const approvalsGetMode = defineOperation({
  id: 'approvals.getMode',
  kind: 'query',
  ownerOnly: true,
  description:
    "The approval mode for tools: `ask` (every change asks), `auto-edit` (file changes run, shell asks), `auto-review` (each call ask would park goes to `decide.ask` first: a pass runs it, a fail refuses it), `full-access` (nothing asks: tools, processes, code mode and MCP callers' writes; `full-auto` is its older name). A thread setting wins over a project setting, which wins over the default; a thread without its own setting is never looser than the thread it was made from (`source: parent`). Without input it resolves the calling scope.",
  input: ModeScope,
  output: Schema.Struct({ mode: ApprovalMode, source: Schema.Literals(['thread', 'parent', 'project', 'default']) }),
})

/** A mode a person chose could not be written, so nothing changed: the one in effect before still is. */
export class ApprovalModeNotSaved extends Schema.TaggedError<ApprovalModeNotSaved>()('ApprovalModeNotSaved', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const approvalsSetMode = defineOperation({
  id: 'approvals.setMode',
  kind: 'mutation',
  personOnly: 'change the approval mode themselves: `notre approvals set-mode`',
  ownerOnly: true,
  description:
    'Sets or clears (`mode: null`) the approval mode of a thread or project. It holds until a person changes it, also after a restart. Only a human participant can change it, so an agent cannot widen its own permissions. Runs only when the person asked.',
  input: Schema.Struct({ level: Schema.Literals(['thread', 'project']), id: Schema.String, mode: Schema.NullOr(ApprovalMode) }),
  output: Schema.Struct({ level: Schema.Literals(['thread', 'project']), id: Schema.String, mode: Schema.NullOr(ApprovalMode) }),
  error: ApprovalModeNotSaved,
})

/** No permission preset has that id; the list comes from `approvals.listPresets`. */
export class ApprovalPresetNotFound extends Schema.TaggedError<ApprovalPresetNotFound>()('ApprovalPresetNotFound', {
  preset: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const approvalsListPresets = defineOperation({
  id: 'approvals.listPresets',
  kind: 'query',
  ownerOnly: true,
  description:
    'Lists the configured permission presets (`approvals.presets`): each has an id, a label and description, the two Codex axes it pairs (`sandboxMode`: read-only, workspace-write, danger-full-access; `approvalPolicy`: untrusted, on-request, never) and the NOTREcode approval mode it applies. Also returns the effective mode, where it came from, and the active preset id (`null` while a step such as `auto-review` has no preset). Read-only.',
  input: ModeScope,
  output: Schema.Struct({
    presets: Schema.Array(ApprovalPreset),
    active: Schema.NullOr(Schema.NonEmptyString),
    mode: ApprovalMode,
    source: Schema.Literals(['thread', 'parent', 'project', 'default']),
    /** The scope the answer is for, echoed so a caller (the TUI screen) can switch that same thread or project. */
    scope: ModeScope,
  }),
})

export const approvalsSetPreset = defineOperation({
  id: 'approvals.setPreset',
  kind: 'mutation',
  personOnly: 'change the approval mode themselves: `notre approvals set-preset`',
  ownerOnly: true,
  description:
    'Switches `thread` or `project` (default: the calling scope) to a permission preset from `approvals.listPresets`: sets the approval mode the preset maps to. Only a human participant can change it, so an agent cannot widen its own permissions. Runs only when the person asked.',
  input: Schema.Struct({ preset: Schema.NonEmptyString, ...ModeScope.fields }),
  output: Schema.Struct({ preset: Schema.String, mode: ApprovalMode, scope: ModeScope }),
  error: Schema.Union([ApprovalModeNotSaved, ApprovalPresetNotFound]),
})

/** One call `auto-review` refused: recorded in the thread as data and in the approvals plugin for one retry. */
export const ApprovalDenial = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  operationId: Schema.String,
  description: Schema.String,
  reason: Schema.String,
  at: Schema.Number,
  /** Whether `approvals.retryDenied` already granted the one retry. */
  retried: Schema.Boolean,
})
export type ApprovalDenial = typeof ApprovalDenial.Type

/** No recent denial matched, or its one retry was already granted. */
export class ApprovalRetryRefused extends Schema.TaggedError<ApprovalRetryRefused>()('ApprovalRetryRefused', {
  id: Schema.NullOr(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const approvalsRetryDenied = defineOperation({
  id: 'approvals.retryDenied',
  kind: 'mutation',
  description:
    'Allows exactly one retry of a recent auto-review denial, by `id` or the newest denial of the calling thread by default. The retried call runs once and is then reviewed again; the denial is not removed. Fails when no recent denial matches or its one retry was already granted. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.optionalKey(Schema.String), thread: Schema.optionalKey(Schema.String) }),
  output: ApprovalDenial,
  error: ApprovalRetryRefused,
})

/** A cycle step could not be entered or left. */
export class ApprovalCycleFailed extends Schema.TaggedError<ApprovalCycleFailed>()('ApprovalCycleFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const approvalsCycleMode = defineOperation({
  id: 'approvals.cycleMode',
  kind: 'mutation',
  personOnly: 'change the approval mode themselves: `notre approvals cycle-mode`',
  ownerOnly: true,
  description:
    'Moves the approval mode (or a contributed step such as `plan`) one step along `approvals.cycle` for `thread` or `project` (default: the calling scope), and returns the mode now in effect. `auto-review` joins the cycle only while `approvals.autoReview.enabled` is true, `plan` only while a plugin contributes that step, and `full-access` per `approvals.cycleFullAccess`. Only a human participant can change it, so an agent cannot widen its own permissions. Runs only when the person asked.',
  input: ModeScope,
  output: Schema.Struct({ mode: ApprovalCycleMode }),
  error: Schema.Union([ApprovalModeNotSaved, ApprovalCycleFailed]),
})

/** File tools that change the workspace: `auto-edit` lets them run. */
export const fileMutations = [fsWrite, fsEdit, fsApplyPatch] as const
/** Tools that run arbitrary commands: only `full-access` (or `full-auto`) lets them run unasked. */
export const shellMutations = [shellRun, shellKill] as const
/** Starting, stopping or typing into a long-running process is a command like `shell.run` (the processes plugin's ids). */
export const processCommandIds = ['processes.start', 'processes.stop', 'processes.restart', 'processes.input'] as const
/**
 * Every tool call that changes the workspace by default: what the approval mode guards and what a shared thread's
 * approval policy asks for in another person's turn (members). Ids that are not loaded guard nothing. Another plugin's
 * tool is not named here: it declares `changesFiles` or `asksAs`, and both rules read those.
 */
export const workspaceChangeIds: ReadonlyArray<string> = [...fileMutations, ...shellMutations].map(operation => operation.id).concat(processCommandIds)

const CallFields = Schema.Record(Schema.String, Schema.Unknown)

/** What a guarded call was given, read the same way by both approval rules. */
export class GuardedCall {
  static readonly fields = Schema.decodeUnknownOption(CallFields)

  /** The input field that names where the call writes files; none for a call that writes none. */
  static placeField({ changesFiles }: AnyOperation, given: typeof CallFields.Type): string | undefined {
    if (changesFiles === undefined || Predicate.isString(changesFiles)) return changesFiles
    return given[changesFiles.field] === undefined ? undefined : changesFiles.field
  }

  /**
   * Whether a call asks under `mode` whatever it was given: one answer can then stand for several calls a person sees
   * together. Where only some calls of an operation ask, each one keeps a card of its own.
   */
  static asksEach({ asksAs, changesFiles, id }: AnyOperation, mode: ApprovalMode | undefined): boolean {
    if (Predicate.isString(asksAs)) return true
    const command = shellMutations.some(operation => operation.id === id) || processCommandIds.some(each => each === id)
    if (mode === 'ask') return command || Predicate.isString(changesFiles) || workspaceChangeIds.includes(id)

    return mode === 'auto-edit' && command
  }

  /** The installations a call names: the one in its address and the one of the agent it names, none where both are here. */
  static ownersNamed(operation: AnyOperation, given: typeof CallFields.Type): ReadonlyArray<string> {
    const { asksAs } = operation
    if (asksAs === undefined || Predicate.isString(asksAs) || !('elsewhere' in asksAs)) return []

    return [GuardedCall.ownerNamed(operation, given), GuardedCall.#installationIn(given['agent'])].filter(owner => owner !== undefined)
  }

  /** The installation in the address a call names: the key of `notre://<key>/…`, or a paired server's `server:<name>`; none where it names neither. */
  static ownerNamed({ asksAs }: AnyOperation, given: typeof CallFields.Type): string | undefined {
    if (asksAs === undefined || Predicate.isString(asksAs) || !('elsewhere' in asksAs)) return undefined
    const named = GuardedCall.#installationIn(given[asksAs.elsewhere])

    // A run may say only its id: `ThreadOfRun` adds the thread it works in.
    return named ?? (asksAs.elsewhere === 'runId' ? GuardedCall.#installationIn(given['thread']) : undefined)
  }

  static #installationIn(address: (typeof CallFields.Type)[string]): string | undefined {
    if (!Predicate.isString(address)) return undefined

    return /notre:\/\/([^/]*)/u.exec(address)?.[1] ?? /^(?:\w+:)?(server:[^/]+)\//u.exec(address)?.[1]
  }

  /** The thread a call names where it can reach another installation, a run's included; none where it names something else. */
  static threadNamed({ asksAs }: AnyOperation, given: typeof CallFields.Type): string | undefined {
    if (asksAs === undefined || Predicate.isString(asksAs) || !('elsewhere' in asksAs)) return undefined
    const address = given[asksAs.elsewhere]
    const thread = asksAs.elsewhere === 'runId' && Predicate.isString(given['thread']) ? given['thread'] : address

    return Predicate.isString(thread) ? thread.replace(/\/run\/[^/]*$/u, '') : undefined
  }

  static readonly #carried = Schema.decodeUnknownOption(
    Schema.Struct({
      attachments: Schema.optional(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(0))),
      annotations: Schema.optional(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(0))),
      parts: Schema.optional(Schema.Array(Schema.Struct({ _tag: Schema.String }))),
      message: Schema.optional(Schema.Struct({ parts: Schema.Array(Schema.Struct({ _tag: Schema.String })) })),
      agent: Schema.optional(Schema.String),
      execution: Schema.optional(Schema.Undefined),
      reply: Schema.optional(Schema.Undefined),
    }),
  )

  /** Whether a call carries text and nothing else, and no second address: only what the caller wrote itself. */
  static onlySays(given: typeof CallFields.Type): boolean {
    return Option.match(GuardedCall.#carried(given), {
      onNone: () => false,
      onSome: ({ parts = [], message, agent }) =>
        [...parts, ...(message?.parts ?? [])].every(({ _tag }) => _tag === 'Text') && GuardedCall.#installationIn(agent) === undefined,
    })
  }

  /** What the call asks as; none for an operation that declares nothing and for a call that only shows what it would do. */
  static asksAs(operation: AnyOperation, given: typeof CallFields.Type): string | undefined {
    const { asksAs } = operation
    if (asksAs === undefined || Predicate.isString(asksAs)) return asksAs
    if ('elsewhere' in asksAs) return GuardedCall.ownersNamed(operation, given).length === 0 ? undefined : asksAs.does
    const does = 'unless' in asksAs ? given[asksAs.unless] !== true : asksAs.onlyWith.some(field => given[field] === true)

    return does ? asksAs.does : undefined
  }
}

export const toolOperations = [
  workspaceRoot,
  workspaceReadRoots,
  fsRead,
  fsReadImage,
  fsCheckImages,
  fsWrite,
  fsEdit,
  fsApplyPatch,
  fsGlob,
  fsGrep,
  fsMentions,
  fsList,
  fsWatch,
  fsReadText,
  fsReveal,
  shellRun,
  shellEnvironment,
  shellOutput,
  shellKill,
] as const
/** Seams for agents NOTREcode launches but whose own tools it does not run: their hooks and their launch call these, no agent gets them as tools. */
export const shellGuardOperations = [shellGuard, shellReadingProgram] as const
/** The seam a read of the past goes through (`fs.readImage` with `revision`); no agent gets it as a tool. */
export const historyOperations = [workspaceFileAt] as const
/** What a Force stop asks of the shell: the agent loop calls these, and no agent gets them as tools. */
export const shellThreadOperations = [shellThreadJobs, shellEndThreadJobs] as const
export const approvalOperations = [
  approvalsGetMode,
  approvalsSetMode,
  approvalsListPresets,
  approvalsSetPreset,
  approvalsRetryDenied,
  approvalsCycleMode,
  approvalCycleSteps,
] as const
/**
 * Opening any path on the machine, for the owner alone: registered by the plugin and reachable from the owner's page
 * and the CLI, but never in `toolOperations`, so no agent (a guest's included) gets them as tools.
 */
export const anyPathOperations = [fsOpen, fsBrowseRoots] as const
/**
 * Downloading a file to the browser: a link for a page and the bytes its route streams. Not in `toolOperations`: an
 * agent hands a person a path, and the person's page makes the link.
 */
export const downloadOperations = [fsDownload, fsDownloadBytes] as const

/**
 * The operations that change which plugin code runs here, each with the field without which it loads none (`undefined`:
 * it always does). While the call review is on they ask in every mode: new code could answer in the judge's place.
 */
const codeLoading: ReadonlyMap<string, string | undefined> = new Map([
  ['config.import', 'install'],
  ['installation.update', undefined],
  ['packs.install', undefined],
  ['packs.remove', undefined],
  ['packs.update', undefined],
  ['plugins.applyRecommended', undefined],
  ['plugins.create', undefined],
  ['plugins.install', undefined],
  ['plugins.remove', undefined],
  ['plugins.revert', undefined],
  ['plugins.sync', undefined],
  ['plugins.update', undefined],
  ['presets.apply', undefined],
  ['presets.install', undefined],
  ['presets.leave', undefined],
])

export class LoadsCode {
  static readonly ids: ReadonlyArray<string> = [...codeLoading.keys()]

  static readonly does = (id: string, given: Readonly<typeof CallFields.Type>): boolean => {
    const field = codeLoading.get(id)

    return codeLoading.has(id) && (field === undefined || given[field] === true)
  }
}
