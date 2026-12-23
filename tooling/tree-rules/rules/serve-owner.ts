import { treeRule } from '../rule.ts'

/**
 * A test that spawns `notre serve` with a clean environment (`extendEnv: false`) passes on the test run's owner pid.
 *
 * The server stops once that pid is gone (`testOwnerLoss`), which is the only thing that ends it when the run is killed
 * before its finalizers: a lander's gate timeout. Without the variable the server never watches anything: on 2026-12-17
 * a multiplayer test's `notre serve` outlived pr-36's timed-out gate on m1 for over an hour, ppid 1.
 */
export const ownerVariable = 'NOTRECODE_TEST_OWNER_PID'
const cleanSpawn = /\bextendEnv:\s*false\b/u
const serveArgv = /['"]serve['"]\s*[\],]/u

const sources = /^(?:(?:apps|plugins)\/[^/]+\/test|packages\/(?:cli|serve|web)-testing\/src)\/.*\.ts$/u

/** The line of the clean spawn in a file that starts a server nobody owns. */
export const serveOwner = treeRule({
  id: 'serve-owner',
  reads: path => sources.test(path),
  scan: file => {
    if (file.text.includes(ownerVariable) || !serveArgv.test(file.text)) return undefined
    const spawn = cleanSpawn.exec(file.text)
    return spawn === null ? undefined : [`${file.path}:${file.text.slice(0, spawn.index).split('\n').length} spawns notre serve without its owner's pid`]
  },
})
