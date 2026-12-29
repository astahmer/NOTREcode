import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ContextCard } from '@notrecode/runtime-contracts/context-cards'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Config, Deferred, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'

/**
 * A scratch context card that answers only once a file exists, loaded by the dev app through `NOTRECODE_WEB_PLUGINS`: it is
 * how a browser test sees a card that is still reading next to bands that are drawn, and then a card that joins late, without
 * a sleep and without a test hook in the product. `NOTRECODE_CARD_GATE` names the file: the test writes it to let the card
 * answer with a need. Until then the card reads, and the line says "still reading" for it.
 */

const gateVariable = 'NOTRECODE_CARD_GATE'

/** A gate nobody writes must not hold a read for good: after this the read fails instead of answering. */
const gateTimeoutMillis = 120_000

/** Wait for the gate: its directory is watched, and one `exists` check runs once the watcher is installed, so no write is missed. */
const waitForGate = (fileSystem: FileSystem.FileSystem, path: Path.Path, file: string) =>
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

export const lateRead = defineOperation({
  id: 'latecard.read',
  kind: 'query',
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Struct({ waiting: Schema.Boolean }),
})

/** The card: it needs the person once its read answers `waiting`, and shows nothing before that. */
const lateCard = {
  _tag: 'ContextCard',
  plugin: 'latecard',
  id: 'late',
  title: 'Late check',
  rank: 250,
  query: { operation: 'latecard.read', input: { threadId: '{threadId}' } },
  has: { field: 'waiting' },
  needs: { field: 'waiting', reason: ['The late check waits for you'] },
  summary: ['waiting for you'],
} as const satisfies ContextCard

export default definePlugin({
  id: 'latecard',
  version: '1.0.0',
  operations: [lateRead],
  setup: Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const gate = yield* Config.option(Config.String(gateVariable))

    return [
      contribute(lateRead).impl({
        name: 'gate',
        run: () =>
          Effect.gen(function* () {
            const file = Option.getOrUndefined(gate)
            if (file === undefined) return yield* Effect.die(new Error(`${gateVariable} is unset: the fixture has no file to wait for`))
            // Tells the test the card has started to read: the test waits on this file, not on a timer.
            yield* fileSystem.writeFileString(path.join(path.dirname(file), 'asked'), 'asked').pipe(Effect.orDie)
            yield* waitForGate(fileSystem, path, file).pipe(
              Effect.timeoutOrElse({
                duration: gateTimeoutMillis,
                orElse: () => Effect.die(new Error(`${gateVariable} file ${file} was not written within ${gateTimeoutMillis} ms`)),
              }),
            )

            return { waiting: true }
          }),
      }),
      contributeUi({ plugin: 'latecard', entries: [lateCard] }),
    ]
  }),
})
