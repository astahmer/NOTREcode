import type { HostLifetime } from '@notrecode/runtime-contracts/services'
import { Effect } from 'effect'

type Lifetime = Pick<typeof HostLifetime.Service, 'submitOnly' | 'takesRuns' | 'besideServer'>

/**
 * Whether this process ever looks after the children (the stalled sweep, the limit resume). A one-shot `notre` command
 * does not: a child it started again would end with it. Each of them swept at its start, 62 commands in 5.8 minutes for
 * 13.4 s of reading, beside a server whose own six sweeps took 0.2 s (2026-12-25).
 */
const sweeps = (lifetime: Lifetime) => lifetime.submitOnly !== true && lifetime.takesRuns !== false

/**
 * A pass that does nothing while a server runs on this home, which makes the same one. Asked before each pass, so a
 * terminal or an MCP server that outlives the server takes over within one interval.
 */
const unlessServed =
  (lifetime: Lifetime) =>
  <A, E, R>(pass: Effect.Effect<A, E, R>): Effect.Effect<void, E, R> =>
    lifetime.besideServer === undefined ? Effect.asVoid(pass) : Effect.flatMap(lifetime.besideServer, served => (served ? Effect.void : Effect.asVoid(pass)))

/** Which process of an installation sweeps its delegations: the server, else one that stays. */
export class SweepOwner {
  static readonly sweeps = sweeps
  static readonly unlessServed = unlessServed
}
