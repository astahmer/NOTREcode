import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * `serve.restart`: the one way a running `notre serve` is replaced by the current build, stopping nothing
 * (plans/03-harness.md "Zero-downtime `notre serve` restart"). Light on purpose (kernel + effect only): the CLI, the web
 * Update panel and an agent tool name it without the runtime's composition root.
 */

/**
 * Set by a `notre serve --hot` on the successor it starts: when that successor was started, in epoch milliseconds. A core
 * file saved since then reached neither server (the old one already handed over, the new one not yet watching), so the
 * successor hands over once more when it finds one. The successor takes it out of its environment as it starts
 * (`apps/cli/src/serve-successor.ts` `takeHotSince`), so nothing it runs inherits it.
 */
export const hotSinceVariable = 'NOTRECODE_HOT_SINCE'

/** The handover drain gate's `runs.start` admit contribution id (`<pluginId>/<name>`), for callers that tell a refused old server from a real loss. */
export const drainGateContribution = 'serve-drain-gate/handed-off'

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
  asksAs: 'restarts the server',
  exposure: ['admin'],
  description:
    "Restarts this installation's `notre serve` on the build installed now, stopping nothing: a new server takes the port over, the old one finishes its turns (external CLI ones too, up to its drain cap) and exits, and open pages reconnect. Answers once the new server is started; `notre serve --restart` waits until it serves. Who asked and `reason` go to the server's log. Runs only when the person asked.",
  input: Schema.Struct({
    /** Why, in one plain sentence part, for the server's log (`because …`): `the checkout moved to a8b5ed16`. */
    reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300)).annotate({ description: 'Why, in a few words; shown with who asked.' })),
  }),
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
    'The last `notre serve` restart whose next server stopped before it served: when, its build, the error and hint it printed and its log; null when the last restart served. Changes nothing.',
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

/** One save `notre serve --hot` handled: what changed, when, and what the server did with it. */
export const HotChange = Schema.Struct({
  /** When the server served or refused the save, epoch milliseconds. */
  at: Schema.Number,
  /** A built-in plugin's source, a core source file, or the web UI's build. */
  kind: Schema.Literals(['plugin', 'core', 'web']),
  /** The plugin package name, `Core`, or `Web UI`. */
  what: Schema.String,
  /** The saved file (or files), relative to the checkout; null when the build named none. */
  file: Schema.NullOr(Schema.String),
  /** What the server did with the save. */
  result: Schema.Literals(['reloaded', 'built', 'handed-over', 'restart-needed', 'failed']),
  /** How long it took, or why it failed; null when nothing more is known. */
  detail: Schema.NullOr(Schema.String),
})
export type HotChange = typeof HotChange.Type

/** Where a `notre serve --hot` server's last web build stands and the last hot change it handled. */
export const HotUpdate = Schema.Struct({
  phase: Schema.Literals(['idle', 'updating', 'failed']),
  /** The build's error while `failed`: the open pages keep the build they have. */
  problem: Schema.NullOr(Schema.String),
  /** The last save hot-reload handled, for the web UI's hot indicator hover card; null before any. */
  last: Schema.NullOr(HotChange),
})
export type HotUpdate = typeof HotUpdate.Type

/** A step of `Runtime.hotUpdate`: a field left out keeps the value the state already had (the last change survives a phase). */
export interface HotUpdatePatch {
  readonly phase?: HotUpdate['phase'] | undefined
  readonly problem?: string | null | undefined
  readonly last?: HotChange | null | undefined
}

/** Applies a patch to the hot update state, keeping fields the patch leaves out (a rebuild keeps the last change). */
export const applyHotUpdate = (current: HotUpdate, patch: HotUpdatePatch): HotUpdate => ({
  phase: patch.phase ?? current.phase,
  problem: patch.problem === undefined ? current.problem : patch.problem,
  last: patch.last === undefined ? current.last : patch.last,
})

export const serveHot = defineOperation({
  id: 'serve.hot',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    "Whether this installation's `notre serve` runs with `--hot`, then each step of its web rebuilds: updating, idle once the build is served, or failed with the reason while open pages keep their build; with the last plugin, core or web change, its time and result. Null when the server is not hot. Read-only.",
  input: Schema.Struct({}),
  output: Schema.NullOr(HotUpdate),
})
