import type { Participant } from '@notrecode/kernel/invocation'
import { defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { Context, type Option, Schema } from 'effect'

/**
 * What a `shell.environment` implementation needs from a shared server: the environments its terminals hold. A project
 * runtime serves every terminal attached to it, so the environment a tool starts from belongs to the calling thread, and
 * the daemon is the only one that knows which terminal that is.
 *
 * The tag lives in a package, not in the CLI: the implementation is `@notrecode/tools-core`'s (a plugin must not import the
 * CLI, and the CLI must not import a plugin), so both meet here. A kernel booted without a shared server (a one-shot
 * command, the dev web app, a plugin's own test) reads it as absent and keeps the process environment.
 */
export interface SharedServerEnvironmentShape {
  /** The environment of the terminal a thread is bound to, if one bound it and `caller` may have it (a guest's turn may not). */
  readonly envFor: (thread: string | undefined, caller?: Participant) => Option.Option<Readonly<Record<string, string>>>
  /** The allowlist subset of the session that booted a project, if a session booted it. */
  readonly projectEnv: (project: string | undefined) => Option.Option<Readonly<Record<string, string>>>
}

export class SharedServerEnvironment extends Context.Service<SharedServerEnvironment, SharedServerEnvironmentShape>()(
  'notrecode/runtime-contracts/SharedServerEnvironment',
) {}

/**
 * The shared server's own protocol (plans/03-harness.md "Shared kernel for terminal sessions"): what a terminal attaches
 * with, and what `notre server status` reads. It lives in a contract package, not in the CLI that serves it, because a
 * terminal that is not the CLI recounts it too — the thin TUI streams `server.session` from `apps/tui`, and importing the
 * daemon's plugin (`apps/cli/src/shared-server/server-plugin.ts`) for one operation would put the whole kernel-side
 * plugin in that client.
 */

/** A project runtime as `server.info` lists it: what `notre server status` shows. */
export const ProjectRuntimeInfo = Schema.Struct({
  project: Schema.String,
  /** Open connections on the router for this project. */
  connections: Schema.Int,
  /** Attached terminals (sessions) of this project. */
  sessions: Schema.Int,
  /** Runs whose live lease this runtime holds: it is never unloaded while one is listed. */
  driving: Schema.Array(Schema.String),
  generation: Schema.Int,
  /** Settings saved since this runtime booted that it keeps at their old value until it reloads. */
  pendingRestart: Schema.Array(Schema.String),
  /** When this project's runtime booted: what `notre server reload <project>` replaces. */
  loadedAt: Schema.Number,
  /** Files it read at boot that changed since (config, a scripted-model script): `notre server reload <project>` applies them. */
  changedConfig: Schema.Array(Schema.String),
  lastUsedAt: Schema.Number,
})
export type ProjectRuntimeInfo = typeof ProjectRuntimeInfo.Type

/** What `server.info` answers, at the daemon's own address and through any project runtime: one shape for both. */
export const ServerInfo = Schema.Struct({
  pid: Schema.Int,
  build: Schema.String,
  sessions: Schema.Int,
  projects: Schema.Array(ProjectRuntimeInfo),
  /** The daemon takes no new sessions and exits as soon as it is idle. */
  draining: Schema.Boolean,
})
export type ServerInfo = typeof ServerInfo.Type

/** The daemon refused something a caller asked for: a project it does not host, or a session while it drains. */
export class SharedServerRefused extends Schema.TaggedError<SharedServerRefused>()('SharedServerRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What a held `server.session` emits: attached once, then draining when the daemon stops taking sessions. */
const SessionEvent = Schema.Union([Schema.TaggedStruct('Attached', { sessionId: Schema.String }), Schema.TaggedStruct('Draining', {})])

export const serverSession = defineOperation({
  id: 'server.session',
  kind: 'subscription',
  description:
    'Attaches this terminal to the shared server: emits Attached once, then Draining when the server starts draining. It ends when the connection does, which stops the runs the terminal started after the detach grace, unless it called server.detach. Runs only when the person asked.',
  input: Schema.Struct({
    cwd: Schema.String,
    project: Schema.String,
    /** The terminal's environment; kept in memory for the threads it binds, never written. */
    env: Schema.Record(Schema.String, Schema.String),
    client: Schema.Struct({ pid: Schema.Int, build: Schema.String }),
  }),
  output: SessionEvent,
  error: SharedServerRefused,
})

export const serverBind = defineOperation({
  id: 'server.bind',
  kind: 'mutation',
  description:
    "Binds a thread to this terminal's environment and records the run it starts, so the session's end stops only its own runs. Runs only when the person asked.",
  input: Schema.Struct({ sessionId: Schema.String, thread: Schema.String, runId: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({}),
  error: SharedServerRefused,
})

export const serverDetach = defineOperation({
  id: 'server.detach',
  kind: 'mutation',
  description: 'Keeps the runs this terminal started running after it closes; without it, closing the terminal stops them. Runs only when the person asked.',
  input: Schema.Struct({ sessionId: Schema.String }),
  output: Schema.Struct({}),
  error: SharedServerRefused,
})

export const serverDrain = defineOperation({
  id: 'server.drain',
  kind: 'mutation',
  description: 'Stops the shared server from taking new sessions and makes it exit as soon as it is idle: no new turn. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  error: SharedServerRefused,
})

export const serverReload = defineOperation({
  id: 'server.reload',
  kind: 'mutation',
  description:
    "Closes one project's runtime and boots it again from the configuration on disk, so settings that wait for a restart apply. Waits until the project is idle unless `now: true`, which stops the turns it runs. Runs only when the person asked.",
  input: Schema.Struct({
    project: Schema.String,
    /** Required to reload a busy project: it interrupts the runs of that project. No default; `--now`, its own flag. */
    now: Schema.optionalKey(PlainOptIn),
  }),
  output: Schema.Struct({}),
  error: SharedServerRefused,
})

export const serverUnload = defineOperation({
  id: 'server.unload',
  kind: 'mutation',
  description:
    'Closes one project runtime the shared server hosts, so it boots again on the next attach. Refused while it drives a run or holds a session. Runs only when the person asked.',
  input: Schema.Struct({ project: Schema.String }),
  output: Schema.Struct({}),
  error: SharedServerRefused,
})

export const serverInfo = defineOperation({
  id: 'server.info',
  kind: 'query',
  description:
    'This shared server: its pid and build, open sessions, every project it hosts with its connections, sessions, driving runs and generation, and whether it is draining.',
  input: Schema.Struct({}),
  output: ServerInfo,
  error: SharedServerRefused,
})

/** Every operation the shared server serves, in the order the daemon contributes them. */
export const serverOperations = [serverSession, serverBind, serverDetach, serverDrain, serverReload, serverUnload, serverInfo] as const
