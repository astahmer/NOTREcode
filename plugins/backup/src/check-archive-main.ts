/**
 * The full check of one archive, in a child the gate starts under `nice -n 19`: rereading gigabytes stays off the
 * server's event loop and yields the CPU to everything else. Prints `{ createdAt, sha256 }` as one JSON line; any
 * failure exits non-zero with the reason on stderr.
 *
 *   node --no-warnings check-archive-main.ts <archive> <home> <sqlite>
 *   notre __check-archive <same arguments>      (a shipped bundle, re-entering itself)
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, Stdio } from 'effect'
import { InstallationBackup } from './backup.ts'
import { Child } from './child-command.ts'

const program = Effect.gen(function* () {
  const [archive = '', home = '', sqlite = ''] = Child.args({ args: yield* (yield* Stdio.Stdio).args, entry: Child.check })

  return yield* InstallationBackup.check({ archive, home, sqlite })
}).pipe(Effect.flatMap(checked => Console.log(JSON.stringify(checked))))

/** Runs this child in the process it is the entry of. Exported, so a bundle re-enters it as `notre __check-archive`. */
export const runCheckArchive = () => NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))

// A source checkout runs this file (`child-command.ts`); a bundle loads it as an entry and calls `runCheckArchive` itself.
if (globalThis.process?.argv[1]?.endsWith('check-archive-main.ts') === true) runCheckArchive()
