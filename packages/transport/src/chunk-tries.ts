import { Effect, Predicate } from 'effect'

/** What Chromium and Firefox, Safari, and Vite (a stylesheet) say of code that could not be fetched. */
const cutOffWords = /dynamically imported module|Importing a module script failed|Unable to preload CSS/iu

/**
 * Whether an `import()` was cut off, as opposed to code that arrived and is wrong: only the words tell, because code that
 * calls what does not exist throws a `TypeError` too. Asking again for code that is wrong answers the same.
 */
const wasCutOff = (cause: unknown): boolean => Predicate.isError(cause) && (cutOffWords.test(cause.message) || wasCutOff(cause.cause))

/** The pause before each further try: five of them, about 8 s in all, so a part that never loads is not asked for ever. */
const pauses = [250, 500, 1_000, 2_000, 4_000]

const waiting = new Set<() => void>()

/** Ends every pause: the connection is back, or the person pressed Retry. Each load starts its tries over. */
export const triesNow = (): void => {
  // Taken out first: a wake lets a load go on, which may wait again.
  const paused = [...waiting]
  waiting.clear()
  for (const wake of paused) wake()
}

/** Waits `millis`, or less when `triesNow` ends it; answers whether it did. */
const pause = (millis: number): Effect.Effect<boolean> =>
  Effect.raceFirst(
    Effect.as(Effect.sleep(millis), false),
    Effect.callback<boolean>(resume => {
      const wake = () => {
        waiting.delete(wake)
        resume(Effect.succeed(true))
      }
      waiting.add(wake)
      return Effect.sync(() => waiting.delete(wake))
    }),
  )

/**
 * A dynamic `import()` tried again while it is cut off (the server restarts, the network drops), a fixed number of times
 * with a growing pause. Fails with what the last try was rejected with.
 */
export const chunkTries = <A>(load: () => Promise<A>, tried = 0): Effect.Effect<A, unknown> =>
  Effect.tryPromise(load).pipe(
    Effect.catch(({ cause }) => {
      const millis = pauses[tried]
      if (millis === undefined || !wasCutOff(cause)) return Effect.fail(cause)

      return Effect.flatMap(pause(millis), woken => chunkTries(load, woken ? 0 : tried + 1))
    }),
  )
