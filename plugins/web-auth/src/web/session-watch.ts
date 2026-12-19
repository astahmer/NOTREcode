import type { ConnectionStatus } from '@notrecode/transport/client'
import { Duration, Effect, Queue, Stream } from 'effect'

/**
 * Why a served page's credential is not enough to enter the app (`LoginSession`'s own verdicts). The watch acts on
 * `expired` alone; a `served` answer resets its cadence and every failure backs off.
 */
export type SessionProblem = 'served' | 'expired' | 'exposure' | 'unreachable' | 'broken'

/**
 * How long a served page waits between credential checks. A revoke closes the login's sockets and the page learns it
 * from its connection at once (`connectionWakes`); this check is only the fallback for what nothing pushes (an expiry
 * reached while connected), so it runs as rarely as Supabase's and Firebase's refresh ticks, not every few seconds.
 */
export class SessionCheck {
  static readonly fallbackMillis = 300_000
  /** The first retry after a check that could not answer. */
  static readonly firstMillis = 5_000
  /** The longest a failing check waits: a page no server answers asks once a minute, never in a 5 s storm. */
  static readonly maxMillis = 60_000

  /** The wait after one verdict: a served page waits the fallback, a failure retries from 5 s, doubling up to the cap. */
  static readonly next = (currentMillis: number, problem: SessionProblem): number => {
    if (problem === 'served') return SessionCheck.fallbackMillis
    if (currentMillis <= 0 || currentMillis >= SessionCheck.fallbackMillis) return SessionCheck.firstMillis
    return Math.min(currentMillis * 2, SessionCheck.maxMillis)
  }
}

/**
 * The connection changes the watch checks on: the page reconnected (a revoked login's socket is closed by the server,
 * and the reconnect is where a refusal shows) or the connection closed for good. The first connect is not news, even
 * when the watch subscribes while the client still reads its initial `reconnecting`, and `reconnecting` alone proves
 * nothing.
 */
export const connectionWakes = (status: Stream.Stream<ConnectionStatus>): Stream.Stream<ConnectionStatus> =>
  status.pipe(
    Stream.changes,
    Stream.dropWhile(each => each !== 'connected'),
    Stream.drop(1),
    Stream.filter(each => each !== 'reconnecting'),
  )

/**
 * The page's tab as the watch needs it. A hidden tab asks nothing at all (no timer, no call), and asks once more the
 * moment it is visible again: a background tab is not a person watching a session.
 */
export interface SessionWatchTab {
  readonly isHidden: () => boolean
  /** Resolves when the tab becomes visible: the watch is parked on it while the tab is hidden. */
  readonly whenVisible: Effect.Effect<void>
}

/**
 * Follows a served page's session: `check` runs on the connection the page already holds (never a socket of its own),
 * at once on a connection wake, otherwise once per fallback interval; a hidden tab is left alone, and a check that
 * keeps failing backs off to one a minute. `expired` ends the page with `onExpired`; nothing else ever fires while the
 * session holds.
 */
export const watchSession = Effect.fn('session watch')(function* (options: {
  readonly tab: SessionWatchTab
  readonly check: Effect.Effect<SessionProblem>
  readonly onExpired: Effect.Effect<void>
  readonly wakes?: Stream.Stream<unknown> | undefined
}) {
  // Wakes that arrive together (a reconnect right after a close) are one reason to check, not several.
  const woken = yield* Queue.sliding<void>(1)
  if (options.wakes !== undefined) yield* Effect.forkChild(Stream.runForEach(options.wakes, () => Queue.offer(woken, undefined)))
  let delayMillis = SessionCheck.fallbackMillis
  while (true) {
    yield* Effect.raceFirst(Effect.sleep(Duration.millis(delayMillis)), Queue.take(woken))
    if (options.tab.isHidden()) {
      yield* options.tab.whenVisible
      // Visible again: ask at once rather than after another full interval.
      delayMillis = 0
      continue
    }
    const problem = yield* options.check
    if (problem === 'expired') return yield* options.onExpired
    delayMillis = SessionCheck.next(delayMillis, problem)
  }
})

/** This browser tab: hidden means backgrounded, and the watch is parked on its next visibility change. */
const browserTab = (): SessionWatchTab => ({
  isHidden: () => document.visibilityState === 'hidden',
  whenVisible: Effect.promise(
    () =>
      new Promise<void>(resolve => {
        const listener = () => {
          if (document.visibilityState === 'hidden') return
          document.removeEventListener('visibilitychange', listener)
          resolve()
        }
        document.addEventListener('visibilitychange', listener)
      }),
  ),
})

/** The served page's watch: its own tab, loaded with the app rather than the entry chunk. Tests pass their own tab. */
export const watchHeldSession = (options: {
  readonly check: Effect.Effect<SessionProblem>
  readonly onExpired: Effect.Effect<void>
  readonly wakes?: Stream.Stream<unknown> | undefined
  readonly tab?: SessionWatchTab | undefined
}): Effect.Effect<void> => watchSession({ tab: options.tab ?? browserTab(), check: options.check, onExpired: options.onExpired, wakes: options.wakes })
