import type { makeWorkService } from '@notrecode/work-service-contract/client'
import { Backup, longestBackup } from '@notrecode/work-service-contract/contract'
import { Effect, FileSystem, Match, Path, Schema } from 'effect'

/** A workspace in a file, and back into an empty workspace. The file names people, so it is private. */

type Service = Effect.Success<ReturnType<typeof makeWorkService>>

export class BackupFailed extends Schema.TaggedError<BackupFailed>()('BackupFailed', { message: Schema.String }) {}

const text = Schema.fromJsonString(Backup)
const formatOf = Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ format: Schema.Int })))

/** The repository a folder is in, links resolved: a backup in one is a commit away from being published. */
const repositoryOf = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let at = yield* fs.realPath(folder)
  for (;;) {
    if ((yield* fs.exists(path.join(at, '.git'))) || (yield* fs.exists(path.join(at, '.jj')))) return at
    const above = path.dirname(at)
    if (above === at) return undefined
    at = above
  }
})

const save = Effect.fn('work backup save')(function* (service: Service, named: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.resolve(named)
  const repository = yield* repositoryOf(path.dirname(file)).pipe(
    Effect.mapError(() => new BackupFailed({ message: `The folder of ${file} could not be read. Make it first, then export again.` })),
  )
  if (repository !== undefined)
    return yield* new BackupFailed({ message: `${file} is inside the repository ${repository}, and a backup names people. Name a file outside of it.` })
  const { backup } = yield* service.send({ _tag: 'Export' })
  const written = yield* Schema.encodeEffect(text)(backup)
  if (new TextEncoder().encode(written).length > longestBackup)
    return yield* new BackupFailed({
      message: 'This workspace is larger than a restore accepts, so nothing was saved. Publish a shorter list, then export again.',
    })
  // Never over a file that is there: an older backup may be the good one.
  yield* fs
    .writeFileString(file, written, { flag: 'wx', mode: 0o600 })
    .pipe(Effect.mapError(() => new BackupFailed({ message: `${file} was not written. Name a file that does not exist yet, in a folder you may write to.` })))

  return { file, items: backup.items.length, people: backup.members.filter(each => each.active).length }
})

const refusal = (reason: string) =>
  Match.value(reason).pipe(
    Match.when(
      'not-empty',
      () => 'This workspace holds something already, and a restore never writes over it. Deploy an empty one, join it with its setup code, then restore.',
    ),
    Match.when('other-workspace', () => 'This is the backup of another workspace, so nothing was written. Check WORKSPACE and the file.'),
    Match.when('broken-backup', () => 'The rows of this backup do not fit together, so nothing was written. Use another backup.'),
    Match.orElse(other => `The service refused it: ${other}. Nothing was written.`),
  )

const bringBack = Effect.fn('work backup restore')(function* (service: Service, file: string) {
  const fs = yield* FileSystem.FileSystem
  // What the decoder says would quote the file, which names people.
  const unreadable = () =>
    new BackupFailed({ message: `${file} could not be read as a backup, so nothing was sent. It may be damaged: use another file that an export wrote.` })
  const written = yield* fs.readFileString(file).pipe(Effect.mapError(unreadable))
  const { format } = yield* formatOf(written).pipe(Effect.mapError(unreadable))
  if (format > 1)
    return yield* new BackupFailed({ message: `${file} was written by a newer version, so nothing was sent. Update NOTREcode, then restore again.` })
  const backup = yield* Schema.decodeEffect(text)(written).pipe(Effect.mapError(unreadable))
  const answer = yield* service.send({ _tag: 'Restore', backup })
  if (answer._tag === 'Refused') return yield* new BackupFailed({ message: refusal(answer.reason) })

  return { items: answer.items, toInvite: answer.toInvite }
})

export const WorkBackup = { save, bringBack }
