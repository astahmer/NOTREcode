import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A browser tab grew to gigabytes because every lazily loaded component Effect UI ever settled stayed reachable: the
 * kernel's `settle` recorded each mount in a module-level list that only a render trims, and `settle` runs outside one.
 * The patch in `patches/@effect__ui@0.0.0.patch` trims it.
 *
 * The child (`./fixtures/ui-settle-collect.ts`) is the only process with `--expose-gc`: it mounts and closes one root per
 * round around a fresh `Component.lazy`, forces collections, and reports how many rounds' components were collected.
 */

const child = new URL('./fixtures/ui-settle-collect.ts', import.meta.url).pathname

const Report = Schema.Struct({ rounds: Schema.Number, settled: Schema.Number, collected: Schema.Number })
const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Report))

/** A failed child still prints one JSON line: its reason and the next step, which the assertion reports. */
const Failure = Schema.Struct({ failed: Schema.String, hint: Schema.String })

const lastLine = (text: string) => text.trim().split('\n').at(-1) ?? ''

const rounds = 40

const run = Effect.scoped(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ['--expose-gc', child, '--rounds', String(rounds)], {
        extendEnv: true,
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
    const [stdout, stderr, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      { concurrency: 3 },
    )

    return { stdout, stderr, code: Number(code) }
  }),
).pipe(Effect.provide(NodeServices.layer))

describe('lazily mounted components', () => {
  it.live(
    'a closed root releases the component its lazy boundary settled',
    () =>
      Effect.gen(function* () {
        const ran = yield* run
        const line = lastLine(ran.stdout)
        assert.strictEqual(ran.code, 0, `${ran.stdout}${ran.stderr}`)
        const failed = Schema.decodeUnknownOption(Failure)(line)
        assert.isTrue(failed._tag === 'None', failed._tag === 'Some' ? `${failed.value.failed} — ${failed.value.hint}` : ran.stdout)
        const report = decodeReport(line)

        assert.strictEqual(report.settled, rounds, 'every round showed the loaded component, so settle ran each time')
        // The last round can still sit in a register or a microtask the collector has not reached.
        assert.isAtLeast(
          report.collected,
          rounds - 1,
          `${rounds - report.collected} of ${rounds} settled components outlived their root; something in the Effect UI kernel still holds them`,
        )
      }),
    60_000,
  )
})
