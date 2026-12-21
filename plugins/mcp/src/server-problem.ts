import type { ServerProblem, ServerStatus } from './contracts/servers.ts'

/** How a connection attempt failed, as the pool saw it: before the raw message is reduced to words. */
export type ConnectFailure =
  | { readonly _tag: 'Unauthorized' }
  | { readonly _tag: 'MissingSecret'; readonly message: string }
  | { readonly _tag: 'Failed'; readonly message: string }

const unreachable = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET|request failed|fetch failed|socket hang up/iu
const missingProgram = /\bENOENT\b|command not found|no such file/iu
const timedOut = /timed? ?out|TimeoutException/iu

const programOf = (target: string) => target.trim().split(/\s+/u)[0] ?? target

/**
 * A failure in plain words and the one fix (Cursor's red dot and short word, dshfiles' one state action): an address
 * nothing answers on, a program that is not there, a secret this installation does not hold, a refusal as unauthorized,
 * a timeout. Anything else says it could not connect; the raw message stays in `ServerStatus.error`.
 */
const of = (input: { readonly transport: ServerStatus['transport']; readonly target: string; readonly failure: ConnectFailure }): ServerProblem => {
  const failure = input.failure
  if (failure._tag === 'Unauthorized') return { summary: 'Needs you to sign in', fix: 'sign-in', detail: 'The server answered 401 Unauthorized.' }
  const detail = failure.message
  if (failure._tag === 'MissingSecret') return { summary: 'A secret it needs is not set', fix: 'edit', detail }
  if (timedOut.test(detail)) return { summary: 'Didn’t answer in time', fix: 'retry', detail }
  if (input.transport === 'stdio' && missingProgram.test(detail))
    return { summary: `Can’t start ${programOf(input.target)}: not found on the server`, fix: 'edit', detail }
  // The address is the open server's own line: the summary does not say it twice (council, round 38).
  if (input.transport === 'http' && unreachable.test(detail)) return { summary: 'Can’t reach the server', fix: 'retry', detail }
  return { summary: 'Couldn’t connect', fix: 'retry', detail }
}

/** A connection that worked and dropped: the next call reconnects, a person may retry now. */
const lost: ServerProblem = { summary: 'Connection lost', fix: 'retry', detail: 'The connection closed after it worked; the next call reconnects.' }

export const ServerProblems = { of, lost }
