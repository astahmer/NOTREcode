import { Effect, FileSystem, Path, Schedule } from 'effect'
import { chromium } from 'playwright-core'

/** Somebody's Chrome, already running with its DevTools port open and one tab. */
export const runningChrome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const profile = yield* fs.makeTempDirectoryScoped()
  const context = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launchPersistentContext(profile, { args: ['--remote-debugging-port=0'] })),
    opened => Effect.promise(() => opened.close()),
  )
  // Chrome answers Playwright before it wrote down its port: this waits for the file, within the test's own bound.
  const port = yield* fs.readFileString(path.join(profile, 'DevToolsActivePort')).pipe(
    Effect.map(written => written.split('\n')[0] ?? ''),
    Effect.orElseSucceed(() => ''),
    Effect.repeat({ while: read => read === '', schedule: Schedule.spaced('20 millis') }),
  )

  return { context, endpoint: `http://127.0.0.1:${port}` }
})
