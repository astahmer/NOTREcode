/**
 * Why the installation refuses a device that has not been let in yet, on both of its doors (the relay channel's
 * `Refused` answer and the transport's `Unauthenticated`): the same refusal a revoked device gets, so this wording is
 * the one thing a page can tell the two apart by (`web/pairing.ts`). One constant, so the host and the page cannot
 * drift apart.
 */
export const waitingRefusal =
  'this device is waiting for its owner to compare the 8-character match code; on the installation run notre devices list, then notre devices confirm <id> --code XXXX-XXXX'
