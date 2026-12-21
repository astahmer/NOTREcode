/**
 * Why the installation refuses a device that has not been let in yet: the same `Unauthenticated` a revoked device gets,
 * so this wording is the one thing a page can tell the two apart by (`web/pairing.ts`). One constant, so the host and
 * the page cannot drift apart.
 */
export const waitingRefusal = 'this device is waiting for its owner to confirm the match code; the owner runs notre devices confirm <id> --code XXXX-XXXX'
