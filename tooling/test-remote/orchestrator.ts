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
class LocalRunRefused extends Schema.TaggedError<LocalRunRefused>()('LocalRunRefused', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

/**
 * CI, `--allow-local` or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1`: the three opt-ins every guard here reads, in one place,
 * because `test:remote` reads the last one too and a second spelling would drift.
 */
const allowsLocal = Effect.fn('local run opt-in')(function* (allowLocal: boolean) {
  const ci = yield* Config.String('CI').pipe(Config.withDefault(''))
  if (allowLocalFrom({ env: ci })) return true
  const env = yield* Config.String('NOTRECODE_TEST_REMOTE_ALLOW_LOCAL').pipe(Config.withDefault(''))

  return allowLocalFrom({ flag: allowLocal, env })
})

/**
 * The one typecheck step both focused runners (`node --run check`, `node --run preflight`) run on this machine: the
 * fleet's whole-repository check on an orchestrator, the local affected check everywhere else. One declaration, so the
 * two cannot drift into different homes.
 */
const typecheckStep = (fleet: boolean): ReadonlyArray<string> => (fleet ? ['node', '--run', 'test:remote', '--', 'typecheck'] : ['node', '--run', 'typecheck'])

/**
 * Whether a typecheck this tool runs belongs to the fleet: workers configured and no opt-in (CI, --allow-local,
 * NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1). The CI half matters for `node --run test:remote -- preflight`, which runs ON a
 * worker where `test:remote` exports CI and no worker list is configured: that preflight check its own tree and never
 * hands the step to another host.
 */
const typechecksOnFleet = Effect.fn('typecheck home')(function* (cwd: string) {
  if (yield* allowsLocal(false)) return false

  return yield* sendsToFleet(cwd)
})

/**
 * Refuses everything a local typecheck entry can ask for on the orchestrator: the whole repository, a scoped package, an
 * `--include` run, `--no-cache` and `typecheck:tsc`. A scoped run starts the same multi-GiB checker as the whole-repository
 * one, and the fleet command checks the whole repository, so it covers every scope a caller could name here (2026-12-22:
 * the whole-repository entry was the only one guarded, and agents ran the scoped ones and `typecheck:tsc` all day).
 */
const refuseLocalTypecheck = Effect.fn('local typecheck guard')(function* (input: { readonly cwd: string; readonly allowLocal: boolean }) {
  if (yield* allowsLocal(input.allowLocal)) return
  if (!(yield* sendsToFleet(input.cwd))) return
  const message = [
    'Typecheck is refused on this machine: it sends checks to the fleet, and one here slows every agent thread it hosts.',
    'Run it on the fleet: node --run test:remote -- typecheck',
    'To run it here anyway, pass --allow-local or set NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1.',
  ].join('\n')
  yield* Console.error(message)

  return yield* new LocalRunRefused({ message })
})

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
  if (yield* allowsLocal(input.allowLocal)) return
  if (!(yield* sendsToFleet(input.cwd))) return
  const message = [
    `${input.what} over the whole repository is refused on this machine: it sends checks to the fleet, and a whole-repository run here slows every agent thread it hosts.`,
    `Run it on the fleet: ${input.fleet}`,
    `Or scope it here: ${input.scoped}`,
    'To run it here anyway, pass --allow-local or set NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1.',
  ].join('\n')
  yield* Console.error(message)

  return yield* new LocalRunRefused({ message })
})

export const Orchestrator = { sendsToFleet, allowsLocal, typecheckStep, typechecksOnFleet, refuseWholeRepo, refuseLocalTypecheck }
