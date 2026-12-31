import { Command } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { Effect, Schema, Stream } from 'effect'
import { ThreadListMessage } from './thread-list-messages.ts'

/** The contracts load with the first read or write: a list nobody keeps folders in never carries them. */
const contracts = pageCode(() => import('../folders-contracts.ts'))

/** What a write that failed says; the folders are read again, so what the list showed ahead of the answer is put back. */
const refused = (error: unknown) => Effect.succeed(ThreadListMessage.FoldersWritten({ error: describeError(error) }))

/** The folders and what is in them (`threads.folders.list`), read again when one changed (`version`). */
const readFolders = (_version: number) =>
  Stream.fromEffect(
    Effect.gen(function* () {
      const { foldersList } = yield* contracts
      const read = yield* KernelClient.use(client => client.invoke(foldersList, {}))

      return ThreadListMessage.ReceivedFolders(read)
    }).pipe(Effect.catch(error => Effect.succeed(ThreadListMessage.FoldersUnread({ error: describeError(error) })))),
  )

class CreateFolder extends Command.Service<CreateFolder>()('thread-list-island/CreateFolder', {
  args: { name: Schema.String, parent: Schema.NullOr(Schema.String), threadId: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, parent, threadId }: { readonly name: string; readonly parent: string | null; readonly threadId: string }) =>
        Effect.gen(function* () {
          const { foldersCreate, foldersPlace } = yield* contracts
          const folder = yield* client.invoke(foldersCreate, { name, ...(parent === null ? {} : { parent }) })
          if (threadId !== '') yield* client.invoke(foldersPlace, { thread: threadId, folder: folder.id })

          return ThreadListMessage.FolderMade({ folder, threadId })
        }).pipe(Effect.catch(error => refused(error)))
    }),
  )
}

class PlaceThread extends Command.Service<PlaceThread>()('thread-list-island/PlaceThread', {
  args: { threadId: Schema.String, folder: Schema.NullOr(Schema.String) },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, folder }: { readonly threadId: string; readonly folder: string | null }) =>
        contracts.pipe(
          Effect.flatMap(({ foldersPlace }) => client.invoke(foldersPlace, { thread: threadId, ...(folder === null ? {} : { folder }) })),
          Effect.as(ThreadListMessage.FoldersWritten({ error: '' })),
          Effect.catch(error => refused(error)),
        )
    }),
  )
}

class RenameFolder extends Command.Service<RenameFolder>()('thread-list-island/RenameFolder', {
  args: { folder: Schema.String, name: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ folder, name }: { readonly folder: string; readonly name: string }) =>
        contracts.pipe(
          Effect.flatMap(({ foldersRename }) => client.invoke(foldersRename, { folder, name })),
          Effect.as(ThreadListMessage.FoldersWritten({ error: '' })),
          Effect.catch(error => refused(error)),
        )
    }),
  )
}

class MoveFolder extends Command.Service<MoveFolder>()('thread-list-island/MoveFolder', {
  args: { folder: Schema.String, parent: Schema.NullOr(Schema.String) },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ folder, parent }: { readonly folder: string; readonly parent: string | null }) =>
        contracts.pipe(
          Effect.flatMap(({ foldersMove }) => client.invoke(foldersMove, { folder, ...(parent === null ? {} : { parent }) })),
          Effect.as(ThreadListMessage.FoldersWritten({ error: '' })),
          Effect.catch(error => refused(error)),
        )
    }),
  )
}

const counted = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`

/** What a folder holds, in the dialog's words: `3 threads and 1 folder`. */
const heldWords = (held: { readonly threads: number; readonly folders: number }): string =>
  [...(held.threads === 0 ? [] : [counted(held.threads, 'thread')]), ...(held.folders === 0 ? [] : [counted(held.folders, 'folder')])].join(' and ')

/**
 * Deletes a folder. An empty one goes at once, since nothing moves; one that holds something asks the page dialog first,
 * naming what it holds and where that goes. No thread is ever deleted with it.
 */
class DeleteFolder extends Command.Service<DeleteFolder>()('thread-list-island/DeleteFolder', {
  args: { folder: Schema.String, into: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog
      const client = yield* KernelClient

      return ({ folder, into }: { readonly folder: string; readonly into: string }) =>
        Effect.gen(function* () {
          const { foldersDelete } = yield* contracts
          const preview = yield* client.invoke(foldersDelete, { folder })
          if (preview.threads + preview.folders > 0) {
            const decision = yield* dialogs.ask({
              plugin: 'threads',
              title: `Delete the folder “${preview.name}”?`,
              body: `It holds ${heldWords(preview)}. Nothing in it is deleted: it all moves to ${into === '' ? 'the top level' : `“${into}”`}.`,
              choices: [{ id: 'confirm', label: 'Delete folder', tone: 'danger' }],
              decidedBy: 'human',
            })
            if (decision._tag === 'Cancelled') return ThreadListMessage.FoldersWritten({ error: '' })
          }
          yield* client.invoke(foldersDelete, { folder, confirm: true })

          return ThreadListMessage.FoldersWritten({ error: '' })
        }).pipe(
          Effect.catchTag('DialogBusy', busy => Effect.succeed(ThreadListMessage.FoldersWritten({ error: `${busy.message}: ${busy.hint}.` }))),
          Effect.catch(error => refused(error)),
        )
    }),
  )
}

/** What the thread list runs on a person's folders. */
export class FolderCommands {
  static readonly read = readFolders
  static readonly create = CreateFolder
  static readonly place = PlaceThread
  static readonly rename = RenameFolder
  static readonly move = MoveFolder
  static readonly remove = DeleteFolder
}
