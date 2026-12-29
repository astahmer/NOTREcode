import type { SessionInstructions } from './contributed-instructions.ts'

/**
 * What the thread's latest session marker says about one session: what that session keeps across a wake or a replay.
 * A wake and a replay run with the first turn's input, which names no session, so only the marker tells which session
 * they go on, and with what it was opened.
 */
export interface KeptSession {
  readonly sessionId: string
  readonly account: string | null
  readonly instructions: SessionInstructions | null
  readonly compactWindow: number | null
  readonly outputCap: number | null
}

export class SessionKept {
  /** The latest marker when it names `session`; null for any other session or none. */
  static keptFor(kept: KeptSession | null, session: string | null): KeptSession | null {
    return session !== null && kept !== null && kept.sessionId === session ? kept : null
  }

  /**
   * The session and account a turn starts on: the latest marker's pair when the thread has one (its account may be null,
   * and stays null), else the input's. A marker wins over the input, so a wake of a session carried to another account
   * keeps the account the marker names.
   */
  static startOf(input: { readonly kept: KeptSession | null; readonly sessionId: string | null; readonly sessionAccount: string | null }): {
    readonly session: string | null
    readonly account: string | null
  } {
    return input.kept === null ? { session: input.sessionId, account: input.sessionAccount } : { session: input.kept.sessionId, account: input.kept.account }
  }

  /**
   * The output cap a session's launch runs with: the turn's own for the session the input names, else the one the latest
   * marker keeps for that same session (a wake or a replay), else the one drawn for a session this turn opens. A session the
   * marker does not name inherits nothing, so a new session id never takes another session's cap.
   */
  static capFor(input: {
    readonly kept: KeptSession | null
    readonly session: string | null
    readonly sessionId: string | null
    readonly sessionCap: number | undefined
    readonly opened: number | undefined
  }): number | undefined {
    if (input.session !== null && input.session === input.sessionId) return input.sessionCap
    const match = SessionKept.keptFor(input.kept, input.session)
    return match === null ? input.opened : (match.outputCap ?? undefined)
  }

  /**
   * The documents a session keeps: what this attempt told it, else what the latest marker of that same session says. A
   * session the marker does not name keeps nothing, so a new session id never inherits another session's documents.
   */
  static keptInstructions(input: {
    readonly kept: KeptSession | null
    readonly session: string
    readonly state: SessionInstructions | null
  }): SessionInstructions | null {
    return input.state ?? SessionKept.keptFor(input.kept, input.session)?.instructions ?? null
  }

  /**
   * What the session's record says once a summary of it ended without failing: every path it read in a message is marked
   * '' in `told`, which never equals a real hash, so the next message tells the session again (a document that still
   * applies in full, one that no longer applies with its line). Null when the summary failed or nothing is pending, so two
   * summaries in one turn write once.
   */
  static afterCompaction(input: { readonly state: SessionInstructions | null; readonly failed: boolean }): SessionInstructions | null {
    const said = input.state?.said ?? []
    if (input.failed || input.state === null || said.length === 0) return null
    return { system: input.state.system, told: { ...input.state.told, ...Object.fromEntries(said.map(path => [path, ''])) }, said: [] }
  }

  /**
   * Whether the marker is written again: when the session or its account differs from the one this turn last marked (the
   * latest marker's, until the turn writes one). An account A, B, A within one turn is marked three times.
   */
  static markerChanged(input: {
    readonly session: string
    readonly account: string | null
    readonly marked: { readonly session: string | null; readonly account: string | null }
  }): boolean {
    return input.session !== input.marked.session || input.account !== input.marked.account
  }
}
