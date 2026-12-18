import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Duration, Effect, FileSystem, Path, Schedule } from 'effect'
import { makeKernel } from '@notrecode/kernel/kernel'
import { processesList, processesShutdown } from '../src/contracts.ts'
import { processesPlugin, processesSupervisorPlugin } from '../src/index.ts'
import { processPaths } from '../src/protocol.ts'
import { installation } from './harness.ts'

/** `true` once `file` is gone, `false` when the deadline passes first: the signal is the file, never a fixed sleep. */
const waitForRemoval = (file: string, timeoutMs: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const exists = yield* fs.exists(file).pipe(
      Effect.orElseSucceed(() => true),
      Effect.repeat({ until: (found: boolean) => !found, schedule: Schedule.spaced(Duration.millis(25)), times: Math.ceil(timeoutMs / 25) }),
    )

    return !exists
  })

/**
 * Nothing outlives its owner: a supervisor whose serve stopped, with no process left to keep, must not live on as an
 * orphan. It cannot see its serve (a restart hands over to a new one on purpose), so it stops once it has nothing
 * running and nobody has asked it anything for `supervisorIdleExitMs`.
 */
describe('processes supervisor idle exit', () => {
  it.live(
    'stops by itself once it runs nothing and nobody calls it',
    () =>
      Effect.gen(function* () {
        const { home } = yield* installation
        const path = yield* Path.Path
        const kernel = yield* makeKernel([processesPlugin({ home, supervisorIdleExitMs: 300 }), processesSupervisorPlugin({ home })]).pipe(
          Effect.provide(NodeServices.layer),
        )
        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* kernel.invoke(processesList, {})
            const paths = processPaths(path, home)
            assert.isTrue(yield* waitForRemoval(paths.registration, 5_000), 'the idle supervisor never stopped')
          }),
          kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )
})
