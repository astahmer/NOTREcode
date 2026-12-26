import { Clock, Duration, Effect, FileSystem } from 'effect'

export const readOrEmpty = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
  })

/** Polls a file until it holds `text`, at most `seconds`: another OS process writes it, so this is real time. */
export const fileHolds = (file: string, text: string, seconds: number) =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + seconds * 1000
    while ((yield* Clock.currentTimeMillis) < until) {
      if ((yield* readOrEmpty(file)).includes(text)) return true
      // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the writer is another OS process and its own file is the only readiness signal; no Deferred or TestClock reaches across it
      yield* Effect.sleep(Duration.millis(100))
    }

    return false
  })
