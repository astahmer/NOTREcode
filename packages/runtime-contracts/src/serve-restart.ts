import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * `serve.restart`: the one way a running `notre serve` is replaced by the current build without interrupting anything
 * (plans/03-harness.md "Zero-downtime `notre serve` restart"). Light on purpose (kernel + effect only): the CLI, the web
 * Update panel and an agent tool name it without the runtime's composition root.
 */

/**
 * Set by a `notre serve --hot` on the successor it starts: when that successor was started, in epoch milliseconds. A core
 * file saved since then reached neither server (the old one already handed over, the new one not yet watching), so the
 * successor hands over once more when it finds one.
 */
export const hotSinceVariable = 'NOTRECODE_HOT_SINCE'

export class ServeRestartFailed extends Schema.TaggedError<ServeRestartFailed>()('ServeRestartFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const ServeRestarted = Schema.Struct({
  /** The server that answered: it stops accepting once the next one binds, finishes the turns it drives, then exits. */
  previousPid: Schema.Int,
  /** The server that takes the port over. */
  nextPid: Schema.Int,
  /** The address both serve, one after the other: pages reconnect to it on their own. */
  url: Schema.String,
  /** Where the next server writes what it prints. */
  log: Schema.String,
})
export type ServeRestarted = typeof ServeRestarted.Type

export const serveRestart = defineOperation({
  id: 'serve.restart',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Restarts this installation's `notre serve` on the build installed now, interrupting nothing: a new server boots, takes the same port over, and the old one stops accepting, finishes the turns it drives (external CLI turns included, up to its drain cap) and exits, while open pages reconnect and resume their streams. Answers once the new server is started; `notre serve --restart` waits until it serves. Runs only when the user asked.",
  input: Schema.Struct({}),
  output: ServeRestarted,
  error: ServeRestartFailed,
})

/**
 * A restart whose next server stopped before it served (owner 2026-12-14: the Update panel kept saying "restart the server
 * to run it" while the new build had refused the config, and the reason sat in serve.log). Written by whoever saw the
 * next server die, the old server or `notre serve --restart`, to `<home>/logs/restart-failed.json`; cleared once a
 * server serves. `error` and `hint` are the lines the next server printed.
 */
export const RestartFailure = Schema.Struct({
  /** When it was seen, epoch milliseconds. */
  at: Schema.Int,
  /** The pid of the server that stopped, when known. */
  nextPid: Schema.NullOr(Schema.Int),
  /** The build it would have run (`installation.version`'s commit, short), when known. */
  target: Schema.NullOr(Schema.String),
  error: Schema.String,
  hint: Schema.String,
  /** Where the whole output is. */
  log: Schema.String,
})
export type RestartFailure = typeof RestartFailure.Type

/** The file a failed restart is recorded in, relative to the home. */
export const restartFailurePath = ['logs', 'restart-failed.json'] as const

export const serveRestartFailure = defineOperation({
  id: 'serve.restartFailure',
  kind: 'query',
  description:
    "The last restart of this installation's `notre serve` whose next server stopped before it served: when, the build it would have run, the error and hint it printed and its log; null when the last restart served. Changes nothing.",
  input: Schema.Struct({}),
  output: Schema.NullOr(RestartFailure),
})

/** How long this installation's server has served and how many updates it took in without a cold start. */
export const ServerUptime = Schema.Struct({
  /** When the server started cold (ms since the epoch): a `notre serve --restart` successor keeps its predecessor's. */
  since: Schema.Number,
  /** Takeovers since then: each successor that took the address over (`serve.restart`, a core save under `--hot`). */
  restarts: Schema.Int,
  /** Built-in plugins reloaded in place under `notre serve --hot`, across those takeovers. */
  reloads: Schema.Int,
})
export type ServerUptime = typeof ServerUptime.Type

/** Where a `notre serve --hot` server's last web build stands: rebuilding, served, or kept out with the reason. */
export const HotUpdate = Schema.Struct({
  phase: Schema.Literals(['idle', 'updating', 'failed']),
  /** The build's error while `failed`: the open pages keep the build they have. */
  problem: Schema.NullOr(Schema.String),
})
export type HotUpdate = typeof HotUpdate.Type

export const serveHot = defineOperation({
  id: 'serve.hot',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    "Whether this installation's `notre serve` runs with `--hot`, then each step of its web rebuilds: updating while a save builds, idle once the build is served, failed with the reason when the open pages keep the build they have. Null when the server is not hot. Read-only.",
  input: Schema.Struct({}),
  output: Schema.NullOr(HotUpdate),
})
