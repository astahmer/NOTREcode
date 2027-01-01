import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ReadError, ThreadsStorageFailure } from './contracts.ts'
import { FolderPlacement, maxFolderName, ThreadFolder } from './folder-rules.ts'

/** A folder's name as it is typed: trimmed, on one line. */
export const FolderName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(maxFolderName)).annotate({
  description: `The folder's name, at most ${maxFolderName} characters.`,
})

/** The id names no folder of the caller's. */
export class FolderNotFound extends Schema.TaggedError<FolderNotFound>()('FolderNotFound', {
  folder: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The folder cannot go there: it would be inside itself. */
export class FolderMoveRefused extends Schema.TaggedError<FolderMoveRefused>()('FolderMoveRefused', {
  folder: Schema.String,
  parent: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const FolderId = Schema.String.annotate({ description: 'Folder id, as `notre threads folders list` prints it.' })

const FolderError = Schema.Union([FolderNotFound, ThreadsStorageFailure])

export const foldersList = defineOperation({
  id: 'threads.folders.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The caller's thread folders, each after the folder it is in, and which folder each of their threads is in. A thread that is not named is at the top level. Folders are one person's own: an agent reads those of the person it works for. Read-only.",
  input: Schema.Struct({}),
  output: Schema.Struct({ folders: Schema.Array(ThreadFolder), placements: Schema.Array(FolderPlacement) }),
  error: ThreadsStorageFailure,
})

export const foldersCreate = defineOperation({
  id: 'threads.folders.create',
  kind: 'mutation',
  exposure: ['ui'],
  invalidates: ['threads.folders.list'],
  description: "Creates a folder in the caller's thread list, at the top level or inside another folder. Runs only when the person asked.",
  input: Schema.Struct({
    name: FolderName,
    parent: Schema.optionalKey(Schema.String).annotate({ description: 'The folder to create it in; absent: the top level.' }),
  }),
  output: ThreadFolder,
  error: FolderError,
})

export const foldersRename = defineOperation({
  id: 'threads.folders.rename',
  kind: 'mutation',
  idempotent: true,
  exposure: ['ui'],
  invalidates: ['threads.folders.list'],
  description: 'Renames a thread folder. Runs only when the person asked.',
  input: Schema.Struct({ folder: FolderId, name: FolderName }),
  output: ThreadFolder,
  error: FolderError,
})

export const foldersMove = defineOperation({
  id: 'threads.folders.move',
  kind: 'mutation',
  idempotent: true,
  exposure: ['ui'],
  invalidates: ['threads.folders.list'],
  description:
    'Moves a thread folder into another one, or to the top level when `parent` is left out, with everything inside it. A folder never goes inside itself. Runs only when the person asked.',
  input: Schema.Struct({
    folder: FolderId,
    parent: Schema.optionalKey(Schema.String).annotate({ description: 'The folder to move it into; absent: the top level.' }),
  }),
  output: ThreadFolder,
  error: Schema.Union([FolderNotFound, FolderMoveRefused, ThreadsStorageFailure]),
})

export const foldersDelete = defineOperation({
  id: 'threads.folders.delete',
  kind: 'mutation',
  asksAs: { does: 'deletes a thread folder', onlyWith: ['confirm'] },
  exposure: ['ui'],
  invalidates: ['threads.folders.list'],
  description:
    'Deletes a thread folder. No thread is deleted: the threads and folders directly in it move to the folder it was in, or to the top level. Without `confirm: true` it deletes nothing and answers what would move. Runs only when the person asked.',
  input: Schema.Struct({
    folder: FolderId,
    confirm: Schema.optionalKey(Schema.Literal(true).annotate({ description: 'True deletes; absent previews it.' })),
  }),
  output: Schema.Struct({
    folder: Schema.String,
    name: Schema.String,
    /** `false`: a preview, nothing changed. */
    deleted: Schema.Boolean,
    /** Where what it holds goes: the folder it was in, `null` for the top level. */
    parent: Schema.NullOr(Schema.String),
    /** The threads directly in it, archived ones included. */
    threads: Schema.Int,
    /** The folders directly in it. */
    folders: Schema.Int,
  }),
  error: FolderError,
})

export const foldersPlace = defineOperation({
  id: 'threads.folders.place',
  kind: 'mutation',
  idempotent: true,
  exposure: ['ui'],
  invalidates: ['threads.folders.list'],
  description:
    "Moves a thread into one of the caller's thread folders, or back to the top level when `folder` is left out. Only the caller's list changes: the thread keeps its project, machine, agent and model. Runs only when the person asked.",
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    folder: Schema.optionalKey(Schema.String).annotate({
      description: 'The folder to move it into, as `notre threads folders list` prints it; absent: the top level.',
    }),
  }),
  output: Schema.Struct({ thread: Schema.String, folder: Schema.NullOr(Schema.String) }),
  error: Schema.Union([ReadError, FolderNotFound]),
})

/** One event each time the caller's folders or placements change, in any window or process on the same database. */
export const foldersChanges = defineOperation({
  id: 'threads.folders.changes',
  kind: 'subscription',
  exposure: ['ui'],
  description: "Internal to the thread list: one event each time the caller's thread folders change. `threads.folders.list` is the read.",
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  onGenerationChange: 'restart',
})

export const threadFolderOperations = [foldersList, foldersCreate, foldersRename, foldersMove, foldersDelete, foldersPlace, foldersChanges] as const
