import { assert, describe, it } from '@effect/vitest'
import type { Connection } from '@notrecode/sdk/client'
import { Cause, Deferred, Effect, Exit } from 'effect'
import { cliErrors, type CliFailure } from '../src/errors.ts'
import { localLoop } from '@notrecode/tui/cli/thin-tui'

/**
 * The local TUI draws before its target exists: `runLocalTui` starts the boot behind the loop and hands the loop a
 * connection whose target loads on the first screen call (plans/30-effect-ui.md, `thin-tui.ts` `localLoop`).
 *
 * A boot that fails must end those calls. It used to load `Effect.never`: a screen asking for its rows waited for a
 * connection that was never coming, so the TUI showed its spinner until `runLocalTui`'s outer race ended the command —
 * the failure reached the caller, the screen never heard it. The connection's error channel is `SdkError`, so the boot
 * `CliFailure` rides the cause; what this pins is that the call ends, with that failure in hand, instead of hanging.
 */
describe('a thin TUI whose boot failed', () => {
  it.live(
    'fails a screen call with the boot failure instead of waiting for a connection that never comes',
    () =>
      Effect.gen(function* () {
        const bootFailure = cliErrors.failure(
          'the kernel did not boot: the project store is locked',
          'Close the other `notre` using this project, then run `notre tui` again.',
          'operation_failed',
        )
        const booted = yield* Deferred.make<Connection, CliFailure>()
        const connection = localLoop.connection(booted)
        yield* Deferred.fail(booted, bootFailure)
        const exit = yield* Effect.exit(connection.invokeEncoded('threads.list', {})).pipe(Effect.timeoutOption('5 seconds'))
        assert.isTrue(exit._tag === 'Some', 'the screen call ended instead of waiting for a boot that already failed')
        if (exit._tag === 'None') return
        assert.isTrue(Exit.isFailure(exit.value), 'a failed boot is a failed call')
        if (Exit.isSuccess(exit.value)) return
        assert.strictEqual(Cause.squash(exit.value.cause), bootFailure, 'the call carries the boot failure, message and hint')
      }),
    // One deferred and one call. `it.live` so the bound is real time: under TestClock a call that never ends would
    // reach the test's own timeout instead, and the failure would name the test rather than the wait.
    20_000,
  )
})
