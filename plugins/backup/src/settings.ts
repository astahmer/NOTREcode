import { Duration, Schema } from 'effect'
// Type only: the archive module loads on the first call, and a boot pays for the contracts only.
import type { GateOptions } from './backup.ts'

/**
 * `plugins.builtin.backup.config`: whether a backup is taken every day, how many stay, how it compresses, and how it paces
 * the attempt that a restart or a cut interrupted. Unset fields keep the measured defaults (`backup.ts`'s `gateDefaults`, `compression.ts`'s level).
 */
export const BackupConfig = Schema.Struct({
  daily: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Take a checked backup every day on its own. Default on. Off, one is still taken before old runs are deleted for good. A day without a good backup shows on the Health page.',
  }),
  keep: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 }))).annotate({
    description:
      'How many automatic backups stay. Default 2. An older one goes only after a newer one passed its check. A backup you took yourself is never removed, and one that was never checked is neither counted nor removed.',
  }),
  minFreeGb: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0.5, maximum: 1_000 }))).annotate({
    description: 'Free disk space, in GB, a backup always leaves. Default 3. With less, no backup starts, and one being written stops and is removed.',
  }),
  compressionLevel: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9 }))).annotate({
    description:
      "The archive's gzip level: 1 is the fastest and the largest, 9 the smallest and the slowest. Default 3, which measured 2.9x fewer milliseconds than zlib's default for a 12 % larger archive (`verification/bench/backup/compression.ts`). The container does not change, so archives written at any level restore and verify.",
  }),
  retry: Schema.optionalKey(
    Schema.Struct({
      firstMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 * 60 }))),
      maxMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 60 }))),
    }),
  ).annotate({
    description:
      'After a gate backup was cut (its child process stopped, or the machine rebooted), wait this long before the next attempt, doubling per cut up to `maxMinutes`, and say so in one log line. Defaults 10 and 360 (six hours): a reboot loop costs one attempt an hour, not one a minute.',
  }),
  attemptMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 * 60 }))).annotate({
    description:
      'How long a server waits for a gate backup another server started before it answers with its own next step, instead of starting a second one. Default 120. The attempt keeps running past it either way.',
  }),
})
export type BackupConfig = typeof BackupConfig.Type

/** What the plugin's gate takes from the stored settings: only the fields a person set, so the defaults stay in code. */
export const backupOptionsOf = (config: BackupConfig): GateOptions => ({
  ...(config.keep === undefined ? {} : { keep: config.keep }),
  ...(config.minFreeGb === undefined ? {} : { minFreeBytes: config.minFreeGb * 1024 ** 3 }),
  ...(config.compressionLevel === undefined ? {} : { level: config.compressionLevel }),
  ...(config.retry === undefined
    ? {}
    : {
        retry: {
          ...(config.retry.firstMinutes === undefined ? {} : { firstMinutes: config.retry.firstMinutes }),
          ...(config.retry.maxMinutes === undefined ? {} : { maxMinutes: config.retry.maxMinutes }),
        },
      }),
  ...(config.attemptMinutes === undefined ? {} : { waitFor: Duration.minutes(config.attemptMinutes) }),
})
