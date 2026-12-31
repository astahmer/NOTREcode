/** A denial that passes by itself or with a new session, by the name it is refused under: nobody has to allow anything. */
export const passingDenials: ReadonlyMap<string, string> = new Map([
  ['transport/limits', 'retry in a moment'],
  ['transport/session', 'reload the page to sign in again, then retry'],
])
