import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Config, Deferred, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'

/**
 * Scratch fixture for the banner geometry test: `banner.pause` waits for `NOTRECODE_BANNER_READY` so the page is
 * watching before `banner.hold` starts, and `banner.hold` waits for `NOTRECODE_BANNER_GATE` so the Working row stays
 * live while the test measures the four banners.
 */

const readyVariable = 'NOTRECODE_BANNER_READY'
const gateVariable = 'NOTRECODE_BANNER_GATE'
const timeoutVariable = 'NOTRECODE_BANNER_GATE_TIMEOUT_MS'

const waitForFile = (fileSystem: FileSystem.FileSystem, path: Path.Path, file: string) =>
  Effect.gen(function* () {
    const name = path.basename(file)
    const ready = yield* Deferred.make<void>()
    const watching = fileSystem.watch(path.dirname(file), { onReady: () => Deferred.doneUnsafe(ready, Effect.void) }).pipe(
      Stream.filter(event => path.basename(event.path) === name),
      Stream.take(1),
      Stream.runDrain,
    )
    const alreadyThere = Deferred.await(ready).pipe(
      Effect.andThen(fileSystem.exists(file)),
      Effect.flatMap(found => (found ? Effect.void : Effect.never)),
    )
    yield* Effect.raceFirst(watching, alreadyThere).pipe(Effect.orDie)
  })

export const pause = defineOperation({
  id: 'banner.pause',
  kind: 'query',
  description: 'Waits for NOTRECODE_BANNER_READY, so the next tool call starts once the page is watching.',
  input: Schema.Struct({}),
  output: Schema.Struct({ waited: Schema.Boolean }),
})

export const held = defineOperation({
  id: 'banner.hold',
  kind: 'query',
  description: 'Holds its answer until NOTRECODE_BANNER_GATE exists. A scratch tool for banner geometry.',
  input: Schema.Struct({
    query: Schema.String,
    nested: Schema.Struct({ mode: Schema.String, limit: Schema.Number }),
    labels: Schema.Array(Schema.String),
  }),
  output: Schema.Struct({ released: Schema.Boolean }),
})

export default definePlugin({
  id: 'banner-hold',
  version: '1.0.0',
  operations: [pause, held],
  setup: Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const ready = yield* Config.option(Config.String(readyVariable))
    const gate = yield* Config.option(Config.String(gateVariable))
    const timeout = yield* Config.option(Config.Int(timeoutVariable))

    return [
      contribute(pause).impl({
        name: 'wait',
        run: () =>
          Effect.gen(function* () {
            const file = Option.getOrUndefined(ready)
            if (file === undefined) return yield* Effect.die(new Error(`${readyVariable} is unset`))
            const millis = Option.getOrElse(timeout, () => 600_000)
            yield* waitForFile(fileSystem, path, file).pipe(
              Effect.timeoutOrElse({
                duration: millis,
                orElse: () => Effect.die(new Error(`${readyVariable} file ${file} was not written within ${millis} ms`)),
              }),
            )

            return { waited: true }
          }),
      }),
      contribute(held).impl({
        name: 'gate',
        run: () =>
          Effect.gen(function* () {
            const file = Option.getOrUndefined(gate)
            if (file === undefined) return yield* Effect.die(new Error(`${gateVariable} is unset`))
            const millis = Option.getOrElse(timeout, () => 600_000)
            yield* waitForFile(fileSystem, path, file).pipe(
              Effect.timeoutOrElse({
                duration: millis,
                orElse: () => Effect.die(new Error(`${gateVariable} file ${file} was not written within ${millis} ms`)),
              }),
            )

            return { released: true }
          }),
      }),
      exposeTools({
        name: 'banner',
        entries: [
          { _tag: 'Tool', operation: pause.id },
          { _tag: 'Tool', operation: held.id },
        ],
      }),
    ]
  }),
})
