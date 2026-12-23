/**
 * A test run of main under `gate-clock.sh`: it starts no file while a landing gate holds the host
 * (`tooling/vitest/yield-to-gate.ts` reads `yieldEnv`), and the time it waited is not run time.
 */

/** The command line that runs a command under the clock: `seconds` without the gates' time, `total` with it; `script` is where gate-clock.sh is on that host. */
const argv = (input: { readonly script: string; readonly lock: string; readonly seconds: number; readonly total: number }): ReadonlyArray<string> => [
  'bash',
  input.script,
  '--seconds',
  String(input.seconds),
  '--total',
  String(input.total),
  '--lock',
  input.lock,
  '--',
]

/** gate-clock.sh beside this file, and in a tree shipped to another host. */
const localScript = `${import.meta.dirname}/gate-clock.sh`
const treeScript = 'tooling/land-shard/gate-clock.sh'

const yieldEnv = (lock: string) => ({ NOTRECODE_YIELD_TO_GATE: lock })

/** The seconds a run waited for gates, from the clock's last line; 0 when it left none. */
const waited = (log: string) => Number([...log.matchAll(/^gate-clock: ran \d+s, waited (\d+)s for gates$/gmu)].at(-1)?.[1] ?? 0)

/** Whether the run was ended at its total limit. */
const totalReached = (log: string) => /^gate-clock: total limit of \d+s reached$/mu.test(log)

export const GateClock = { argv, localScript, treeScript, yieldEnv, waited, totalReached }
