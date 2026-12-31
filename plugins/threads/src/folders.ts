import { contribute } from '@notrecode/kernel/contribution'
import { principalOf } from '@notrecode/kernel/delegation'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { type EventBusShape, EventTopic } from '@notrecode/events-bus'
import type { Migration } from '@notrecode/storage'
import { Clock, Effect, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { type ReadError, ThreadsStorageFailure } from './contracts.ts'
import { FolderRules, type ThreadFolder } from './folder-rules.ts'
import {
  FolderMoveRefused,
  FolderNotFound,
  foldersChanges,
  foldersCreate,
  foldersDelete,
  foldersList,
  foldersMove,
  foldersPlace,
  foldersRename,
} from './folders-contracts.ts'

export const foldersMigrations: ReadonlyArray<Migration> = [
  {
    // One person's folders and the threads they put in them. A thread is in one folder at most; with no row it is at the top level.
    id: '038-thread-folders',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE thread_folders (
          id TEXT PRIMARY KEY, participant TEXT NOT NULL, name TEXT NOT NULL, parent_id TEXT, created_at INTEGER NOT NULL
        )`,
        Effect.andThen(
          sql`CREATE INDEX thread_folders_participant ON thread_folders (participant)`,
          Effect.andThen(
            sql`CREATE TABLE thread_folder_items (
              participant TEXT NOT NULL, thread_id TEXT NOT NULL, folder_id TEXT NOT NULL, PRIMARY KEY (participant, thread_id)
            ) WITHOUT ROWID`,
            // A purge clears a thread's place in everybody's folders.
            Effect.asVoid(sql`CREATE INDEX thread_folder_items_thread ON thread_folder_items (thread_id)`),
          ),
        ),
      ),
    ),
  },
]

const FolderRow = Schema.Struct({ id: Schema.String, name: Schema.String, parent: Schema.NullOr(Schema.String) })
type FolderRow = typeof FolderRow.Type
const ItemRow = Schema.Struct({ thread: Schema.String, folder: Schema.String, archived: Schema.Number })
const decodeFolders = Schema.decodeUnknownEffect(Schema.Array(FolderRow))
const decodeItems = Schema.decodeUnknownEffect(Schema.Array(ItemRow))

const storageFailure = (cause: { readonly message: string }) =>
  new ThreadsStorageFailure({ message: cause.message, hint: 'Check the server can write its database, then retry.' })

const failStorage = (cause: { readonly message: string }) => Effect.fail(storageFailure(cause))

const unknownFolder = (folder: string) =>
  new FolderNotFound({ folder, message: `no thread folder ${folder}`, hint: 'List your folders and their ids: notre threads folders list' })

/** The person whose folders changed: only their own lists read again. */
const foldersTopic = EventTopic.make({ name: 'threads.folders', schema: Schema.String })

export interface FoldersContext {
  readonly sql: SqlClient.SqlClient
  readonly bus: EventBusShape
  /** The id a person's own marks on a thread are kept under; fails when the caller names a thread that is not there. */
  readonly markedThread: (thread: string) => Effect.Effect<string, typeof ReadError.Type>
}

/** Whose folders a call reads and writes: the caller's, or those of the person an agent works for. */
const ownerOf = Effect.map(CurrentInvocation, invocation => principalOf(invocation.participant).id)

const readFolders = (sql: SqlClient.SqlClient, owner: string) =>
  sql`SELECT id, name, parent_id AS parent FROM thread_folders WHERE participant = ${owner}`.pipe(
    Effect.flatMap(decodeFolders),
    Effect.mapError(storageFailure),
  )

/** Which folder each thread is in. A thread this store does not hold (shared from another installation) is never archived here. */
const readItems = (sql: SqlClient.SqlClient, owner: string) =>
  sql`SELECT items.thread_id AS thread, items.folder_id AS folder, threads.archived_at IS NOT NULL AS archived
    FROM thread_folder_items items LEFT JOIN threads ON threads.id = items.thread_id
    WHERE items.participant = ${owner} ORDER BY items.thread_id`.pipe(Effect.flatMap(decodeItems), Effect.mapError(storageFailure))

const listOf = Effect.fn('thread folders list')(function* (sql: SqlClient.SqlClient, owner: string) {
  const { rows, items } = yield* Effect.all({ rows: readFolders(sql, owner), items: readItems(sql, owner) })
  const open = new Map<string, number>()
  for (const item of items) if (item.archived === 0) open.set(item.folder, (open.get(item.folder) ?? 0) + 1)

  return {
    folders: FolderRules.inTreeOrder(rows).map((row): ThreadFolder => ({ ...row, path: FolderRules.pathOf(rows, row.id), threads: open.get(row.id) ?? 0 })),
    placements: items.map(item => ({ thread: item.thread, folder: item.folder, archived: item.archived !== 0 })),
  }
})

const ownFolder = (rows: ReadonlyArray<FolderRow>, folder: string) => {
  const found = rows.find(row => row.id === folder)

  return found === undefined ? Effect.fail(unknownFolder(folder)) : Effect.succeed(found)
}

/** The folder as `threads.folders.list` shows it, after a write. */
const answered = Effect.fn('thread folder answered')(function* (sql: SqlClient.SqlClient, owner: string, folder: string) {
  const { folders } = yield* listOf(sql, owner)
  const found = folders.find(each => each.id === folder)

  return found === undefined ? yield* unknownFolder(folder) : found
})

export const folderContributions = ({ sql, bus, markedThread }: FoldersContext) => {
  const changed = (owner: string) => bus.publish(foldersTopic, owner)

  // What a write checks and what it writes are one transaction: two windows never make a loop or fill a deleted folder between them.
  return [
    contribute(foldersList).impl({ name: 'sqlite', strength: 'default', run: () => Effect.flatMap(ownerOf, owner => listOf(sql, owner)) }),
    contribute(foldersCreate).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const owner = yield* ownerOf
          const id = WallClock.randomId()
          const at = yield* Clock.currentTimeMillis
          yield* Effect.gen(function* () {
            if (input.parent !== undefined) yield* ownFolder(yield* readFolders(sql, owner), input.parent)
            yield* sql`INSERT INTO thread_folders (id, participant, name, parent_id, created_at)
                VALUES (${id}, ${owner}, ${input.name.trim()}, ${input.parent ?? null}, ${at})`
          }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage))
          yield* changed(owner)

          return yield* answered(sql, owner, id)
        }),
    }),
    contribute(foldersRename).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const owner = yield* ownerOf
          yield* ownFolder(yield* readFolders(sql, owner), input.folder)
          yield* sql`UPDATE thread_folders SET name = ${input.name.trim()} WHERE id = ${input.folder} AND participant = ${owner}`.pipe(
            Effect.mapError(storageFailure),
          )
          yield* changed(owner)

          return yield* answered(sql, owner, input.folder)
        }),
    }),
    contribute(foldersMove).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const owner = yield* ownerOf
          yield* Effect.gen(function* () {
            const rows = yield* readFolders(sql, owner)
            const folder = yield* ownFolder(rows, input.folder)
            const parent = input.parent === undefined ? null : yield* ownFolder(rows, input.parent)
            const problem = FolderRules.moveProblem(rows, input.folder, input.parent ?? null)
            if (problem !== undefined && parent !== null)
              return yield* new FolderMoveRefused({
                folder: input.folder,
                parent: parent.id,
                message: problem === 'itself' ? `“${folder.name}” cannot go inside itself` : `“${parent.name}” is inside “${folder.name}”`,
                hint: 'Pick a folder that is not inside it, or name none for the top level: notre threads folders list',
              })
            yield* sql`UPDATE thread_folders SET parent_id = ${input.parent ?? null} WHERE id = ${input.folder} AND participant = ${owner}`
          }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage))
          yield* changed(owner)

          return yield* answered(sql, owner, input.folder)
        }),
    }),
    contribute(foldersDelete).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const owner = yield* ownerOf
          const answer = yield* Effect.gen(function* () {
            const rows = yield* readFolders(sql, owner)
            const { id, name, parent } = yield* ownFolder(rows, input.folder)
            const items = yield* readItems(sql, owner)
            const deleted = input.confirm === true
            if (deleted) {
              if (parent === null) yield* sql`DELETE FROM thread_folder_items WHERE participant = ${owner} AND folder_id = ${id}`
              else yield* sql`UPDATE thread_folder_items SET folder_id = ${parent} WHERE participant = ${owner} AND folder_id = ${id}`
              yield* sql`UPDATE thread_folders SET parent_id = ${parent} WHERE participant = ${owner} AND parent_id = ${id}`
              yield* sql`DELETE FROM thread_folders WHERE participant = ${owner} AND id = ${id}`
            }

            return {
              folder: id,
              name,
              deleted,
              parent,
              threads: items.filter(item => item.folder === id).length,
              folders: rows.filter(row => row.parent === id).length,
            }
          }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage))
          if (answer.deleted) yield* changed(owner)

          return answer
        }),
    }),
    contribute(foldersPlace).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const owner = yield* ownerOf
          const thread = yield* markedThread(input.thread)
          const folder = input.folder ?? null
          yield* Effect.gen(function* () {
            if (folder === null) return yield* sql`DELETE FROM thread_folder_items WHERE participant = ${owner} AND thread_id = ${thread}`
            yield* ownFolder(yield* readFolders(sql, owner), folder)
            return yield* sql`INSERT INTO thread_folder_items (participant, thread_id, folder_id) VALUES (${owner}, ${thread}, ${folder})
                ON CONFLICT (participant, thread_id) DO UPDATE SET folder_id = excluded.folder_id`
          }).pipe(sql.withTransaction, Effect.catchTag('SqlError', failStorage))
          yield* changed(owner)

          return { thread, folder }
        }),
    }),
    contribute(foldersChanges).impl({
      name: 'live',
      strength: 'default',
      run: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const owner = yield* ownerOf
            const deliveries = yield* bus.subscribe(foldersTopic)

            return deliveries.pipe(
              Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value === owner),
              Stream.map(() => ({})),
            )
          }),
        ),
    }),
  ]
}
