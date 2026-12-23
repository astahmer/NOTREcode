import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { consumerRuns } from '../consumer-runs.ts'

describe('what the landing consumer runs', () => {
  it.live(
    'lists its entry closure, the queue tooling and the install inputs, not the code a land of another plugin changes',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const runs = yield* consumerRuns(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
        for (const file of [
          'plugins/integration-queue/src/landing-ledger-main.ts',
          'plugins/integration-queue/src/landing-checkout.ts',
          'plugins/integration-queue/src/landing-consumer.ts',
          // Reached through package names and several imports deep: the closure crosses packages and does not stop at the first.
          'packages/kernel/src/bounded-output.ts',
          'packages/kernel/src/hints.ts',
          'tooling/land-queue/',
          'pnpm-lock.yaml',
        ]) {
          assert.include(runs, file)
        }
        // 2878's files: its land drained lane 1 for the whole of lane 2's gate on 2026-12-21.
        for (const file of ['apps/tui/src/app/commands.ts', 'plugins/backlog/src/mentions.ts', 'plugins/cli-repl/src/repl-loop.ts']) {
          assert.notInclude(runs, file)
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
