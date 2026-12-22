/** Two heartbeats: one lost beat is a busy event loop or a slow frame, two in a row is a worker that is not answering. */
const silentAfterHeartbeats = 2

/** Whether a session has gone so long without a frame that the id behind it is up for replacement. */
export const isSilent = (options: { readonly silentMs: number; readonly heartbeatMs: number }) => options.silentMs > silentAfterHeartbeats * options.heartbeatMs

/**
 * How long a worker has been silent while this process was awake to hear it (the arithmetic of Chord's link heartbeat).
 * A laptop that slept or a held event loop wakes to an old `heardAt` while the worker's heartbeats wait unread, so the
 * time a check came late is this process's own silence. Only that time is forgiven: a dead worker still runs out of its
 * lease on a machine that keeps stalling.
 */
export const leaseSilence = (options: {
  readonly leaseTtlMs: number
  readonly heartbeatMs: number
  /** How often `read` is called: a call a whole interval late says this process was not running. */
  readonly everyMs: number
  readonly now: number
  readonly heardAt: number
}) => {
  // A pause just before this watch hides behind an old `heardAt`, so a live worker first gets two heartbeats to be read.
  const graceMs = Math.max(0, options.leaseTtlMs - silentAfterHeartbeats * options.heartbeatMs)
  let { heardAt, now: checkedAt } = options
  let forgivenMs = Math.max(0, checkedAt - heardAt - graceMs)

  return {
    read: (at: { readonly now: number; readonly heardAt: number }): number => {
      if (at.heardAt !== heardAt) {
        heardAt = at.heardAt
        forgivenMs = 0
      }
      const lateMs = at.now - checkedAt - options.everyMs
      checkedAt = at.now
      if (lateMs >= options.everyMs) forgivenMs = Math.min(forgivenMs + lateMs, at.now - heardAt)
      return at.now - heardAt - forgivenMs
    },
  }
}
