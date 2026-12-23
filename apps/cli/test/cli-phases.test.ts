import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * Where one process system test's seconds go, as a measurement rather than a claim: five in-process boots of the CLI,
 * each timed from the call to the command's own read. It is what a real spawn adds to (a process start, 2–4 s on the
 * fleet) and what a test that boots the CLI once per case pays.
 *
 * A probe, not a guard: the numbers are the output, and it asserts only that each boot was timed.
 */

describe('where a process system test’s seconds go', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'five boots, each timed from the call to the answer',
      () =>
        Effect.gen(function* () {
          const home = yield* scratch
          const boots: Array<number> = []
          for (let index = 0; index < 5; index += 1) {
            const started = yield* Clock.currentTimeMillis
            const answer = yield* runCliIn({ home: home.home, project: home.project, args: ['status'] })
            const booted = yield* Clock.currentTimeMillis
            assert.isTrue(answer.success, answer.output)
            boots.push(booted - started)
          }
          console.log(`[cli-phases] ${JSON.stringify({ boots })}`)
          for (const boot of boots) assert.isAbove(boot, 0, 'a boot took some time')
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})
