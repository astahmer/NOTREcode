/**
 * The full check of one archive, in a child the gate starts under `nice -n 19`: rereading gigabytes stays off the
 * server's event loop and yields the CPU to everything else. Prints `{ createdAt, sha256 }` as one JSON line; any
 * failure exits non-zero with the reason on stderr.
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, Stdio } from 'effect'
import { InstallationBackup } from './backup.ts'

Effect.gen(function* () {
  const [archive = '', home = '', sqlite = ''] = yield* (yield* Stdio.Stdio).args
  return yield* InstallationBackup.check({ archive, home, sqlite })
}).pipe(
  Effect.flatMap(checked => Console.log(JSON.stringify(checked))),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
)
