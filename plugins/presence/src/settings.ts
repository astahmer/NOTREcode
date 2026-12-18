import { Schema } from 'effect'

/**
 * The plugin configuration (`plugins.builtin.presence.config`), schema-only so the runtime reads it without loading the
 * plugin. Every field has a default: enabling presence needs nothing else.
 */

const Millis = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

export const PresenceOptions = Schema.Struct({
  /**
   * How long one heartbeat keeps a watcher listed. A lease past it disappears on the next read. Unset: three heartbeats,
   * kept between 30 000 and 3 600 000.
   */
  ttlMillis: Schema.optionalKey(Millis(1_000, 3_600_000)).annotate({
    description:
      'How long one heartbeat keeps a watcher listed. A lease past it disappears on the next read. Unset: three heartbeats, kept between 30 000 and 3 600 000.',
  }),
  /**
   * A watcher not seen for this long is still listed but marked stale (it missed a heartbeat). Unset: one and a half
   * heartbeats, kept between 15 000 and 3 600 000.
   */
  staleAfterMillis: Schema.optionalKey(Millis(500, 3_600_000)).annotate({
    description:
      'A watcher not seen for this long is still listed but marked stale (it missed a heartbeat). Unset: one and a half heartbeats, kept between 15 000 and 3 600 000.',
  }),
  /** The heartbeat interval clients are told to use (`heartbeatMillis` in every answer). Default 10 000. */
  heartbeatMillis: Schema.optionalKey(Millis(500, 3_600_000)).annotate({
    description: 'The heartbeat interval clients are told to use (`heartbeatMillis` in every answer). Default 10 000.',
  }),
  /** At most this often a heartbeat also deletes the expired leases of every thread, not only its own. Default 60 000. */
  sweepEveryMillis: Schema.optionalKey(Millis(1_000, 86_400_000)).annotate({
    description: 'At most this often a heartbeat also deletes the expired leases of every thread, not only its own. Default 60 000.',
  }),
  /** List the agent runs active in the thread (from `runs.list`, no write) as `agent` watchers. Default true. */
  includeRuns: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'List the agent runs active in the thread (from `runs.list`, no write) as `agent` watchers. Default true.',
    default: true,
  }),
  /** Watchers one answer lists at most; `watching` still counts every participant. Default 50. */
  maxWatchers: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))).annotate({
    description: 'Watchers one answer lists at most; `watching` still counts every participant. Default 50.',
  }),
  /**
   * How long one keystroke keeps a person "typing" in a thread's composer: the composer renews it while keys are pressed,
   * and a send ends it at once. Default 5 000.
   */
  typingMillis: Schema.optionalKey(Millis(1_000, 60_000)).annotate({
    description:
      'How long one keystroke keeps a person "typing" in a thread\'s composer: the composer renews it while keys are pressed, and a send ends it at once. Default 5 000.',
  }),
  /** Contribute the "N watching" chip to the thread header and the avatars to thread rows. Default true. */
  panel: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Contribute the "N watching" chip to the thread header and the avatars to thread rows. Default true.',
    default: true,
  }),
})
export type PresenceOptions = typeof PresenceOptions.Type

export interface PresenceSettings {
  readonly ttlMillis: number
  readonly staleAfterMillis: number
  readonly heartbeatMillis: number
  readonly sweepEveryMillis: number
  readonly includeRuns: boolean
  readonly maxWatchers: number
  readonly typingMillis: number
  readonly panel: boolean
}

const MAX_LEASE_MILLIS = 3_600_000

/** Unset lease windows follow the heartbeat, so a slower beat never expires a lease between two beats. */
export const settingsOf = (options: PresenceOptions): PresenceSettings => {
  const heartbeatMillis = options.heartbeatMillis ?? 10_000
  return {
    ttlMillis: options.ttlMillis ?? Math.min(MAX_LEASE_MILLIS, Math.max(30_000, 3 * heartbeatMillis)),
    staleAfterMillis: options.staleAfterMillis ?? Math.min(MAX_LEASE_MILLIS, Math.max(15_000, Math.round(1.5 * heartbeatMillis))),
    heartbeatMillis,
    sweepEveryMillis: options.sweepEveryMillis ?? 60_000,
    includeRuns: options.includeRuns ?? true,
    maxWatchers: options.maxWatchers ?? 50,
    typingMillis: options.typingMillis ?? 5_000,
    panel: options.panel ?? true,
  }
}
