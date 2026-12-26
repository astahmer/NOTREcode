/** What tells a turn that waits for a spent limit to refill, as `runs.list` answers it. */
interface WaitingTurn {
  readonly runId: string
  readonly state: string
  readonly pendingWait?: { readonly key: string; readonly until: number | null } | null | undefined
}

/**
 * How the id of a turn that waits for a spent limit to refill starts (agent-runtimes `quotaResume`). A turn with such an id
 * runs only on an account whose own reading proves room, and waits for the refill otherwise: it never spends extra usage.
 */
const resumePrefix = 'quota-resume-'

/** How the key of every wait on a spent plan's reset starts. */
const resetKey = 'quota-reset:'

/** A reset this close is waited for: going on elsewhere reads the whole conversation again. */
const shortWaitMillis = 15 * 60_000

/** A turn parked until a spent plan refills: how agent-runtimes writes it, and how every other plugin recognises it. */
export const QuotaWait = {
  resumePrefix,
  resetKey,
  shortWaitMillis,
  /** Whether a spent plan refills within that time; a reset already past does not. */
  refillsSoon: (until: number, now: number) => until > now && until - now <= shortWaitMillis,
  /** Whether a turn is a follow-up of one a spent limit ended. */
  followsUp: (runId: string | undefined) => runId?.startsWith(resumePrefix) === true,
  /** A follow-up that waits (for the reset, or for its account's sign-in), or a turn whose only accounts are spent. */
  holds: (run: WaitingTurn) => run.state === 'waiting' && (run.runId.startsWith(resumePrefix) || run.pendingWait?.key.startsWith(resetKey) === true),
  /** When a turn parked on a reset goes on by itself; null where the time is unknown or it waits for something else. */
  until: (run: Omit<WaitingTurn, 'runId'>) => (run.state === 'waiting' && run.pendingWait?.key.startsWith(resetKey) === true ? run.pendingWait.until : null),
}
