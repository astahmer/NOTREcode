import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'

/** A deleting pass refused: no verified backup younger than the limit, and none could be taken. */
class BackupGateRefused extends Schema.TaggedError<BackupGateRefused>()('BackupGateRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const RecentBackup = Schema.Struct({ archive: Schema.String, createdAt: Schema.Int, taken: Schema.Boolean })

const decodeRecentBackup = Schema.decodeUnknownEffect(RecentBackup)

const decodeCause = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.NonEmptyString }))

// An `OperationFailed` carries no message of its own: the backup's own error, with the reason, sits in `error`.
const causeOf = (error: { readonly _tag: string; readonly message: string; readonly error?: unknown }) =>
  Option.getOrElse(decodeCause(error._tag === 'OperationFailed' ? error.error : error), () => ({ message: error.message || error._tag })).message

/**
 * Before a pass deletes rows for good: a verified backup younger than `maxAgeHours`, reused or taken now
 * (`installation.recentBackup`). Called by id, so a plugin need not depend on the backup plugin; without it, or when
 * no backup verifies, the pass is refused.
 */
export const ensureRecentBackup = Effect.fn('recent backup ensure')(function* (options: { readonly maxAgeHours: number }) {
  const kernel = yield* Kernel
  return yield* kernel.invokeEncoded('installation.recentBackup', { maxAgeHours: options.maxAgeHours }).pipe(
    Effect.flatMap(decodeRecentBackup),
    Effect.mapError(
      error =>
        new BackupGateRefused({
          message: `no verified backup younger than ${options.maxAgeHours} h, and none could be taken: ${causeOf(error)}`,
          hint: 'Run `notre backup create`, check it with `notre backup preview <archive>`, then retry.',
        }),
    ),
  )
})
