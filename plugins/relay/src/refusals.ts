/**
 * Why the installation refuses a device that has not been let in yet, on both of its doors (the relay channel's
 * `Refused` answer and the transport's `Unauthenticated`): the same refusal a revoked device gets, so this wording is
 * the one thing a page can tell the two apart by (`web/pairing.ts`). One constant, so the host and the page cannot
 * drift apart.
 */
export const waitingRefusal =
  'this device is waiting for its owner to compare the 8-character match code; on the installation run notre devices list, then notre devices confirm <id> --code XXXX-XXXX'

/**
 * Why a phone asking for a thread through the relay (M58) did not get in, as the host's `Refused` answer carries it: the
 * phone page tells the cases apart by these words, so the host and the page share one constant per case.
 */
export const askRefusals = {
  /** No such thread, or nobody opened it to requests: one wording for both, so a link never probes which threads exist. */
  closed: 'this thread takes no requests from a phone; ask the person who shared it for a new link',
  /** This phone already waits on this thread, or the thread already has its few waiting phones. */
  busy: 'too many requests wait on this thread; try again in a few minutes',
  denied: 'the person who shares this thread turned the request down',
  expired: 'nobody answered within five minutes; ask again, or ask the person who shares this thread to look at their inbox',
  /**
   * M63 (D153): the installation stopped, or the connection to it dropped, before anyone answered. The request ended with
   * it (a server that stops ends it, one that crashed ends it when it starts again), so asking again is the way on.
   */
  stopped: 'the connection to the installation ended before anyone answered; ask again once it is back',
  /**
   * M63 (D153): this phone's key is already one of the installation's relay devices, so it is that device asking, not a
   * new phone: it has its access already, and a second request would replace the device it is.
   */
  already: 'this phone is already let in to this installation; open the app, or ask the person who shares the thread to remove it first',
} as const
