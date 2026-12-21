import { Config, Console, Effect, Schedule } from 'effect'
import { ServeExit } from '../../src/serve-exit.ts'

/**
 * A server's stop in its own process, for `serve-exit.system.test.ts`: `SERVE_EXIT_TEARDOWN=stuck` holds a drive whose
 * teardown never ends, `clean` one that ends at once, `lingering` one that ends while a fiber outside its scope keeps
 * the event loop alive. The grace comes from `NOTRECODE_SERVE_EXIT_GRACE_MS`.
 */
const program = Effect.gen(function* () {
  const teardown = yield* Config.String('SERVE_EXIT_TEARDOWN')
  const grace = yield* ServeExit.grace
  yield* ServeExit.bounded({
    grace,
    report: line => Console.error(line),
    serving: exit =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => (teardown === 'stuck' ? Effect.never : Effect.void))
          // A retry loop its plugin's teardown never reached (pid 28064 on 2026-12-20, alive 6 hours after "stopped").
          if (teardown === 'lingering') yield* Effect.forkDetach(Effect.repeat(Effect.void, Schedule.spaced('1 second')))
          yield* exit.arm(Effect.succeed(['run-held']))
          yield* Console.log('stopped')
        }),
      ),
  }).pipe(Effect.provideService(ServeExit.ownsProcess, true))
})

Effect.runFork(program)
