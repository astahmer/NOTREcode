import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { Config, Console, Effect, FileSystem, Path, Runtime, Schema } from 'effect'
import { allowLocalFrom } from './route.ts'

/**
 * The machine that sends checks to the fleet is the orchestrator: it hosts the agent threads, so a whole-repository
 * typecheck or lint there competes with every one of them (owner, 2026-12-19: children ran both on the M4 overnight).
 * The signal is the one `node --run land` and `test:remote` already read: a remote worker is configured.
 */

/**
 * Whether a remote worker is configured: `NOTRECODE_TEST_REMOTE_WORKERS` names one or several, or the untracked workspace
 * `.notrecode/test-workers.json`, or the user-level `$NOTRECODE_HOME/test-workers.json`.
 */
const sendsToFleet = Effect.fn('remote workers configured')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const listed = yield* Config.String('NOTRECODE_TEST_REMOTE_WORKERS').pipe(Config.withDefault(''))
  if (listed.trim() !== '') return true
  if (yield* fs.exists(path.join(cwd, '.notrecode/test-workers.json'))) return true
  const notrecodeHome = yield* Config.String('NOTRECODE_HOME').pipe(Config.withDefault(''))
  const userHome = yield* Config.String('HOME').pipe(Config.withDefault(''))
  const home = installationHomeOf({ env: { NOTRECODE_HOME: notrecodeHome, HOME: userHome }, path })
  if (home === undefined) return false

  return yield* fs.exists(path.join(home, 'test-workers.json'))
})

/** The refusal is printed whole before the exit, so the fleet command is the last thing the caller reads. */
class WholeRepoRefused extends Schema.TaggedError<WholeRepoRefused>()('WholeRepoRefused', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

/**
 * Refuses a whole-repository run on the orchestrator. CI, a fleet host (no worker configured) and an explicit
 * `--allow-local` or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1` (the opt-in `test:remote` already reads) run it.
 */
const refuseWholeRepo = Effect.fn('whole repository guard')(function* (input: {
  readonly cwd: string
  readonly what: string
  readonly fleet: string
  readonly scoped: string
  readonly allowLocal: boolean
}) {
  const ci = yield* Config.String('CI').pipe(Config.withDefault(''))
  if (allowLocalFrom({ env: ci })) return
  const env = yield* Config.String('NOTRECODE_TEST_REMOTE_ALLOW_LOCAL').pipe(Config.withDefault(''))
  if (allowLocalFrom({ flag: input.allowLocal, env })) return
  if (!(yield* sendsToFleet(input.cwd))) return
  const message = [
    `${input.what} over the whole repository is refused on this machine: it sends checks to the fleet, and a whole-repository run here slows every agent thread it hosts.`,
    `Run it on the fleet: ${input.fleet}`,
    `Or scope it here: ${input.scoped}`,
    'To run it here anyway, pass --allow-local or set NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1.',
  ].join('\n')
  yield* Console.error(message)

  return yield* new WholeRepoRefused({ message })
})

export const Orchestrator = { sendsToFleet, refuseWholeRepo }
