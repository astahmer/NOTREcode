import * as NodeServices from '@effect/platform-node/NodeServices'
import { HeavyRuns } from '@notrecode/host'
import { Effect } from 'effect'

/**
 * One heavy run asking for a slot, as its own process, so the queue meets several of them at once
 * (`heavy-runs.system.test.ts`). Prints the admission as one JSON line and exits.
 *
 * Usage: `node fixtures/admit.ts <workspace> <command> <waitMs>`, with the queue directory in
 * `NOTRECODE_HEAVY_QUEUE_DIR` as the test sets it.
 */
const [workspace, command, waitMs] = process.argv.slice(2)

Effect.runPromise(
  HeavyRuns.admit({
    env: process.env,
    workspace: workspace ?? '/w',
    command: command ?? 'vitest:system',
    fleet: 'node --run test:remote -- system <files>',
    waitMs: Number(waitMs ?? 0),
    // A test's own patience: these processes meet in a scratch directory, not on a person's machine.
    pollMs: 20,
  }).pipe(Effect.provide(NodeServices.layer)),
).then(
  admitted => {
    console.log(JSON.stringify(admitted))
    process.exit(0)
  },
  error => {
    console.error(String(error))
    process.exit(1)
  },
)
