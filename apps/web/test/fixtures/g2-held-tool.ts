import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Config, Deferred, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'

/**
 * A scratch tool that answers only once a file exists, loaded by the dev app through `NOTRECODE_WEB_PLUGINS`: it is how a
 * browser test watches a call that is still running, and then watches it finish, without a sleep and without a test hook
 * in the product. Two switches, both read from the dev process's environment:
 *
 * - `NOTRECODE_G2_GATE` (`/tmp/…/released`): the file the call waits for. The test writes it to release the call, and
 *   `NOTRECODE_G2_GATE_TIMEOUT_MS` (a minute by default) is how long the call waits before it fails loudly.
 * - `NOTRECODE_G2_HIDE_TIMING=1`: the negative control. This plugin filters the timing slot item
 *   (`turn-summary.tool-meta`) out of `ui.contributions`, so the same fixture draws the row with no timing beside it and
 *   the running assertion has nothing to find. It uses the product's own contribution seam, so no product code changes.
 */

const gateVariable = 'NOTRECODE_G2_GATE'
const timeoutVariable = 'NOTRECODE_G2_GATE_TIMEOUT_MS'
const hideTimingVariable = 'NOTRECODE_G2_HIDE_TIMING'

/** A gate nobody writes must not hold a turn for good: a minute, then the call fails instead of answering. */
const gateTimeoutMillis = 60_000

/**
 * Wait for the gate: its directory is watched, and one `exists` check runs once the watcher is installed, so a gate the
 * test wrote before that moment is still seen and every later write arrives as an event -- no moment lies between the
 * two. `Effect.timeoutOrElse` turns a gate nobody writes into a loud failure rather than a call the run leaves hanging.
 */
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
    yield* Effect.raceFirst(watching, alreadyThere).pipe(
      // A gate directory the test never created is the fixture's misconfiguration, not a refusal a turn can answer.
      Effect.orDie,
    )
  })

/**
 * One read-only tool the agent may call: a query, so the loop runs it without an approval card. Its answer says whether
 * the gate opened, so a gate the test forgot to open finishes the turn instead of hanging it.
 */
export const held = defineOperation({
  id: 'g2.hold',
  kind: 'query',
  description: 'Holds its answer until the file named by NOTRECODE_G2_GATE exists, then says whether it opened. A scratch tool, loaded only by a web test.',
  input: Schema.Struct({}),
  output: Schema.Struct({ released: Schema.Boolean }),
})

/**
 * `ui.contributions` without the timing slot item: the timing UI, disabled by a fixture rather than by config. A finalize
 * applies in reverse order, so this one declares itself before the agent loop's own (`ui-agent-loop`, the contribution
 * that adds the timing item) to see the list the loop added to.
 */
const hideTiming = whenLoaded(
  contribute(uiContributions).finalize({
    name: 'g2-hide-timing',
    before: ['agent-loop/ui-agent-loop'],
    map: (entries: ReadonlyArray<UiContribution>) =>
      Effect.succeed(entries.filter(entry => !(entry._tag === 'SlotItem' && entry.slot === 'timeline.tool.meta'))),
  }),
)

export default definePlugin({
  id: 'g2-held-tool',
  version: '1.0.0',
  operations: [held],
  setup: Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const gate = yield* Config.option(Config.String(gateVariable))
    const timeout = yield* Config.option(Config.Int(timeoutVariable))
    const hidden = yield* Config.option(Config.String(hideTimingVariable))

    return [
      contribute(held).impl({
        name: 'gate',
        run: () =>
          Effect.gen(function* () {
            const file = Option.getOrUndefined(gate)
            if (file === undefined) return yield* Effect.die(new Error(`${gateVariable} is unset: the fixture has no file to wait for`))
            const millis = Option.getOrElse(timeout, () => gateTimeoutMillis)
            yield* waitForGate(fileSystem, path, file).pipe(
              Effect.timeoutOrElse({
                duration: millis,
                orElse: () => Effect.die(new Error(`${gateVariable} file ${file} was not written within ${millis} ms`)),
              }),
            )

            return { released: true }
          }),
      }),
      exposeTools({ name: 'g2', entries: [{ _tag: 'Tool', operation: held.id }] }),
      ...(Option.getOrUndefined(hidden) === '1' ? [hideTiming] : []),
    ]
  }),
})
