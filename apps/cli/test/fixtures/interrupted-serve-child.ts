import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { Config, Console, Effect, Fiber, Schedule, Stream } from 'effect'
import { served } from '../../src/served.ts'

/** What `notre serve` does with its home's lock and a signal, without the server (`serve-guard.test.ts`). Signals end it as `src/start.ts` does. */
const serving = Effect.gen(function* () {
  const home = yield* Config.String('NOTRECODE_HOME')
  yield* served.claim({ home, notreCommand: 'notre' })
  yield* served.noteInterrupt(home)
  yield* Console.log('serving')

  // What keeps the process up, as a server's socket does.
  return yield* Effect.repeat(Effect.void, Schedule.spaced('1 second'))
}).pipe(Effect.scoped)

const program = Effect.gen(function* () {
  const host = yield* Host
  const command = yield* Effect.forkChild(serving)
  yield* Stream.merge(host.onSignal('SIGINT'), host.onSignal('SIGTERM')).pipe(
    Stream.take(1),
    Stream.runForEach(() => Effect.forkDetach(Fiber.interrupt(command))),
    Effect.forkChild({ startImmediately: true }),
  )
  yield* Fiber.await(command)
})

// Not `NodeRuntime.runMain`, which listens to the same signals itself: `start.ts` does not use it either.
Effect.runFork(program.pipe(Effect.provide(NodeServices.layer)))
