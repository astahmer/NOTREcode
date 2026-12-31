/**
 * What a `notre serve` that runs below normal priority says, once for `notre serve`, `notre serve status` and
 * `notre doctor`. A server inherits the priority of the shell that typed it, and every restart by itself keeps it; an agent's
 * shell runs at a lowered one, so its server waits behind every build. A normal user can lower a priority and never
 * raise it again: only a server started from an ordinary shell is back at normal. A machine that lowers every `node` by
 * a rule of its own (the idle class) is the exception: there no shell helps, only the rule.
 */

/** `ProcessStanding` of `@notrecode/host`: `niceness` is `undefined` where the OS does not say. */
interface Standing {
  readonly niceness: number | undefined
  readonly idleClass: boolean
}

/** Whether the OS runs this process after the others. An unknown niceness is not reported. */
const lowered = (standing: Standing): boolean => standing.idleClass || (standing.niceness !== undefined && standing.niceness > 0)

const nice = (standing: Standing) => (standing.niceness === undefined ? 'nice unknown' : `nice ${String(standing.niceness)}, normal is 0`)

export const ServerPriority = {
  lowered,
  /** The state in words, after `the server` or `this shell`. */
  summary: (standing: Standing) =>
    standing.idleClass
      ? `runs in this machine's idle class (${nice(standing)}), so every other program goes first when the machine is busy`
      : `runs at a lowered priority (${nice(standing)}), so other programs go first when the machine is busy`,
  /** The one next step. `command` is how this installation's `notre` is typed (`notreCommandFor`). */
  hint: (standing: Standing, command: string) =>
    standing.idleClass
      ? `A rule of this machine puts \`node\` programs there, whichever terminal starts them: take \`node\` out of that rule (the \`ananicy\` service has one), then run \`${command} serve --restart\`.`
      : `Run \`${command} serve --restart\` in your own terminal, from the project folder, not in an agent's shell: a restart from a lowered shell stays lowered.`,
} as const
