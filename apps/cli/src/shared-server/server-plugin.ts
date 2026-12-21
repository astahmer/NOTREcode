import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { Duration, Effect, Option, Ref, Schema, Stream, SubscriptionRef } from 'effect'
import type { SessionRegistryShape } from './sessions.ts'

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
type SessionEvent = typeof SessionEvent.Type

export const serverSession = defineOperation({
  id: 'server.session',
  kind: 'subscription',
  description:
    'Attaches this terminal to the shared server: emits Attached once, then Draining when the daemon starts draining. It ends when the connection does, which interrupts the runs the terminal started after the detach grace, unless it called server.detach. Runs only when the user asked.',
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
    "Binds a thread to this terminal's environment and records the run it starts, so the session's end interrupts only its own runs. Runs only when the user asked.",
  input: Schema.Struct({ sessionId: Schema.String, thread: Schema.String, runId: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({}),
  error: SharedServerRefused,
})

export const serverDetach = defineOperation({
  id: 'server.detach',
  kind: 'mutation',
  description: 'Keeps the runs this terminal started running after it closes; without it, closing the terminal interrupts them. Runs only when the user asked.',
  input: Schema.Struct({ sessionId: Schema.String }),
  output: Schema.Struct({}),
  error: SharedServerRefused,
})

const serverDrain = defineOperation({
  id: 'server.drain',
  kind: 'mutation',
  description: 'Stops the shared server from taking new sessions and makes it exit as soon as it is idle: no new turn. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  error: SharedServerRefused,
})

export const serverReload = defineOperation({
  id: 'server.reload',
  kind: 'mutation',
  description:
    "Closes one project's runtime and boots it again from the configuration on disk, so settings that wait for a restart apply. Waits until the project is idle unless `now: true`, which interrupts the turns it runs. Runs only when the user asked.",
  input: Schema.Struct({
    project: Schema.String,
    /** Required to reload a busy project: it interrupts the runs of that project. No default; `--now`, its own flag. */
    now: Schema.optionalKey(PlainOptIn),
  }),
  output: Schema.Struct({}),
  error: SharedServerRefused,
})

const serverUnload = defineOperation({
  id: 'server.unload',
  kind: 'mutation',
  description:
    'Closes one project runtime the shared server hosts, so it boots again on the next attach. Refused while it drives a run or holds a session. Runs only when the user asked.',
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

const serverOperations = [serverSession, serverBind, serverDetach, serverDrain, serverReload, serverUnload, serverInfo] as const

/** What the per-project plugin reaches on the daemon it runs in. Plain closures: one daemon owns one of each. */
export interface SharedServerHost {
  readonly pid: number
  readonly build: string
  /** Set once the daemon drains; `server.session` reads it and its stream turns into `Draining`. */
  readonly draining: SubscriptionRef.SubscriptionRef<boolean>
  readonly projects: Effect.Effect<ReadonlyArray<ProjectRuntimeInfo>>
  readonly drain: Effect.Effect<void>
  readonly reload: (options: { readonly project: string; readonly now: boolean }) => Effect.Effect<void, SharedServerRefused>
  readonly unload: (project: string) => Effect.Effect<void, SharedServerRefused>
  readonly grace: Duration.Duration
}

/** The operations `notre` and the router expose: everything but the runs plugin's internal trio (plan §2.3). */
const internalOperations = new Set(['runs.recover', 'runs.drive', 'runs.body'])

/**
 * Ends the runs a closed terminal started. The agent loop owns the operation, and a daemon booted without that plugin has
 * no turn to interrupt: it is called by id, so a kernel that answers `UnknownOperation` is not a failure worth a line.
 */
const interrupt = (kernel: KernelShape, runId: string) =>
  kernel.invokeEncoded('agent.interrupt', { runId }).pipe(
    Effect.catchTag('ResolutionError', error => (error.kind === 'UnknownOperation' ? Effect.void : Effect.fail(error))),
    Effect.catchCause(cause =>
      Effect.logWarning(`shared server: could not interrupt run ${runId} of a closed terminal; stop it with \`notre runs cancel ${runId}\``, cause),
    ),
  )

/** Serves every operation a terminal may call, and never the internal ones, whatever another chunk contributes. */
export const sharedServerExposure = (operation: { readonly id: string }) => !internalOperations.has(operation.id)

export const sharedServerPlugin = (options: { readonly project: string; readonly sessions: SessionRegistryShape; readonly host: SharedServerHost }): Plugin => {
  const { sessions, host } = options
  /** Ends a session: closes it, then interrupts what it started unless it detached. Never blocks the connection's teardown. */
  const endSession = (sessionId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const runIds = yield* sessions.close(sessionId)
      yield* Effect.forEach(runIds, runId => interrupt(kernel, runId), { concurrency: 4, discard: true })
    })
  const sessionStream = (input: typeof serverSession.input.Type) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const opened = yield* Ref.make(Option.none<string>())

        const attached = Stream.fromEffect(
          Effect.gen(function* () {
            if (SubscriptionRef.getUnsafe(host.draining))
              return yield* new SharedServerRefused({
                message: 'the shared server is draining: it takes no new sessions',
                hint: 'Start a fresh one by running the command again; the draining daemon exits once its last session ends.',
              })
            const session = yield* sessions.open(input)
            yield* Ref.set(opened, Option.some(session.sessionId))

            return { _tag: 'Attached' as const, sessionId: session.sessionId }
          }),
        )
        const draining = SubscriptionRef.changes(host.draining).pipe(
          Stream.filter(draining => draining),
          Stream.map(() => ({ _tag: 'Draining' as const })),
          Stream.take(1),
        )
        return Stream.concat(attached, draining).pipe(
          Stream.ensuring(
            Effect.gen(function* () {
              const sessionId = yield* Ref.get(opened)
              if (Option.isNone(sessionId)) return
              // The terminal may be reconnecting: give it the grace period to call server.detach before its runs stop.
              yield* Effect.forkDetach(Effect.andThen(Effect.sleep(host.grace), endSession(sessionId.value)))
            }),
          ),
        )
      }),
    )
  const refusedProject = (project: string) =>
    new SharedServerRefused({
      message: `the shared server does not host ${project}`,
      hint: 'Attach to it first: connect with ?project=<path>, or run the command from that directory.',
    })
  return definePlugin({
    id: 'shared-server',
    version: '1.0.0',
    operations: [...serverOperations],
    setup: Effect.succeed([
      contribute(serverSession).impl({ name: 'sessions', run: sessionStream }),
      contribute(serverBind).impl({
        name: 'sessions',
        run: input =>
          Effect.gen(function* () {
            if (Option.isNone(sessions.get(input.sessionId)))
              return yield* new SharedServerRefused({
                message: `no open session ${input.sessionId}`,
                hint: 'Reopen the terminal: a session ends with its connection.',
              })
            yield* sessions.bind({ sessionId: input.sessionId, thread: input.thread, runId: input.runId })

            return {}
          }),
      }),
      contribute(serverDetach).impl({
        name: 'sessions',
        run: input =>
          Effect.gen(function* () {
            yield* sessions.detach(input.sessionId)

            return {}
          }),
      }),
      contribute(serverDrain).impl({ name: 'daemon', run: () => Effect.as(host.drain, {}) }),
      contribute(serverReload).impl({
        name: 'daemon',
        run: input =>
          Effect.gen(function* () {
            const now = input.now === true
            const loaded = yield* host.projects
            if (!loaded.some(info => info.project === input.project)) return yield* refusedProject(input.project)
            // Detached: reloading this very project closes the runtime serving this call, so answer before it closes.
            yield* Effect.forkDetach(
              host
                .reload({ project: input.project, now })
                .pipe(Effect.catchCause(cause => Effect.logWarning(`shared server: reload of ${input.project} failed`, cause))),
            )

            return {}
          }),
      }),
      contribute(serverUnload).impl({
        name: 'daemon',
        run: input =>
          Effect.gen(function* () {
            const loaded = yield* host.projects
            if (!loaded.some(info => info.project === input.project)) return yield* refusedProject(input.project)
            yield* Effect.forkDetach(
              host.unload(input.project).pipe(Effect.catchCause(cause => Effect.logWarning(`shared server: unload of ${input.project} failed`, cause))),
            )

            return {}
          }),
      }),
      contribute(serverInfo).impl({
        name: 'daemon',
        run: () =>
          Effect.gen(function* () {
            return {
              pid: host.pid,
              build: host.build,
              sessions: sessions.count(),
              projects: yield* host.projects,
              draining: SubscriptionRef.getUnsafe(host.draining),
            }
          }),
      }),
    ]),
  })
}
