import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, Path } from 'effect'
import { FanInGraph } from '../fan-in/graph.ts'

/**
 * `node tooling/land-queue/consumer-runs.ts`: every path of the checkout it sits in that the landing consumer runs, one per
 * line. That is the import closure of its entry, the queue's own tooling it spawns, and the files `pnpm install` reads. The
 * consumer's self-update drains a lane only when a new main changes one of them
 * (`plugins/integration-queue/src/landing-checkout.ts`).
 */

const entry = 'plugins/integration-queue/src/landing-ledger-main.ts'
const always = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']
const spawned = ['tooling/land-queue/', 'tooling/land-line/']

export const consumerRuns = Effect.fn('consumer runs')(function* (root: string) {
  const runs = yield* FanInGraph.closure({ root, entry })
  if (Array.isReadonlyArrayEmpty(runs)) return []

  return [...always, ...spawned, ...runs].toSorted()
})

if (import.meta.main) {
  Effect.gen(function* () {
    const path = yield* Path.Path
    const paths = yield* consumerRuns(yield* path.fromFileUrl(new URL('../..', import.meta.url)))
    yield* Console.log(paths.join('\n'))
  }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
}
