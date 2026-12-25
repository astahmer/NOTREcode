import { Duration, Effect, Schedule } from 'effect'

/** How long a server is taken to be restarting: until then a client asks often, after that it is taken to be away. */
const restarting = Duration.toMillis('1 minute')
const longest = { restarting: Duration.seconds(1), away: Duration.seconds(5) } as const

export const Reconnect = {
  /**
   * The pause before each attempt after a drop. It doubles from 100 ms and stays at 1 s for the first minute, so a client is
   * back within about a second of a restarted server instead of up to 5. After that minute it is 5 s:
   * a machine that is off for the night is not asked every second. Each pause differs by up to a fifth, so the clients of one
   * server do not all come back in the same instant.
   */
  pauses: Schedule.exponential('100 millis').pipe(
    Schedule.modifyDelay(({ duration, elapsed }) => Effect.succeed(Duration.min(duration, elapsed < restarting ? longest.restarting : longest.away))),
    Schedule.jittered,
  ),
}
