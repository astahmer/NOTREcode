import { OwnEntry } from '@notrecode/host'

/** What the running build offers a spawner: the daemon beside it, or its own entry to re-enter. */
export interface SupervisorEntryFacts {
  readonly daemonExists: boolean
  readonly daemonFile: string
  readonly execPath: string
  readonly script: string | undefined
}

/** The program that starts a supervisor: the runtime to run it with, and its arguments before `--home`. */
export interface SupervisorEntry {
  readonly command: string
  readonly args: ReadonlyArray<string>
}

/**
 * How this build starts the process supervisor, or `undefined` when it cannot. A source checkout runs `daemon.ts` through
 * `node`; a compiled binary (its script lives in `$bunfs`) and the Node bundle (`node dist/notre.mjs`) re-enter their own
 * entry as `__supervisor`, which `apps/cli/src/main.ts` routes to the same daemon module.
 */
export const supervisorEntry = (facts: SupervisorEntryFacts): SupervisorEntry | undefined => {
  if (facts.daemonExists) return { command: facts.execPath, args: [facts.daemonFile] }
  const [command, ...args] = OwnEntry.reenter({ execPath: facts.execPath, script: facts.script, args: ['__supervisor'] }) ?? []

  return command === undefined ? undefined : { command, args }
}
