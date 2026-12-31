import { shellQuote } from '../shell-quote.ts'
import type { ReplCalls } from '@notrecode/agent-loop/cli/turn'
import type { ReplLoopOptions, ReplShell } from '@notrecode/cli-repl/loop'
import { Host } from '@notrecode/host'
import { type ClientError, connect, Disconnected, encodedOperation, type TransportClient } from '@notrecode/transport/client'
import { Cause, Deferred, Effect, Exit, FileSystem, Option, Predicate, Record, Ref, Scope, Semaphore, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { commandTable } from '../command-table.ts'
import { cliErrors, type CliFailure } from '../errors.ts'
import { attachFailureLine } from './failure.ts'
import { callGenerated } from '../exposed/call.ts'
import { SlashArgv } from '@notrecode/cli-plugin/argv'
import { exposedManifest } from '../exposed/manifest.ts'
import { exposedPlan, type GeneratedCommand } from '../exposed/plan.ts'
import { Output } from '../output.ts'
import type { CliRequirements } from '../runtime.ts'
import { type SharedServerAttached, sharedServer, sharedServerSlots, type SharedServerRequirements } from './attach.ts'
import { buildKey } from './build-id.ts'
import { serverBind, serverDetach, serverSession } from './server-plugin.ts'

/*
 * The shared-server half of the thin REPL (`thin-repl.ts`): the slot, the transport, the session and the `/command` calls
 * over it. Its own module, loaded once the prompt is drawn, because none of it is needed to draw one.
 */

/** What the loop runs on once it is known: the shared server's connection, or this process's runtime. */
export interface ReplBackend {
  readonly calls: ReplCalls
  readonly slashFallback: (words: ReadonlyArray<string>) => Effect.Effect<void, CliFailure, CliRequirements>
  readonly runGenerated: ReplShell<GeneratedCommand, CliRequirements>['runGenerated']
  readonly onThread?: ReplLoopOptions<GeneratedCommand, CliRequirements>['onThread']
  readonly onProjectSwitch?: ReplLoopOptions<GeneratedCommand, CliRequirements>['onProjectSwitch']
  readonly onDetach?: ReplLoopOptions<GeneratedCommand, CliRequirements>['onDetach']
  /** Ends what the backend holds when the loop returns: the connections, or the runtime. */
  readonly close: Effect.Effect<void>
  /** Fails when the backend can no longer serve the loop (the in-process boot failed); never succeeds. */
  readonly failed: Effect.Effect<void, CliFailure>
}

/** One project's connection: the transport, the session it holds, and whether the socket went away under it. */
interface Live {
  readonly attached: SharedServerAttached
  readonly client: TransportClient
  readonly sessionId: string
  /** Set when the transport reported a drop (a kill, a restart): the next call reconnects before it runs. */
  readonly dropped: Ref.Ref<boolean>
  readonly close: Effect.Effect<void>
}

interface Hub {
  /** The project this session acts on. */
  readonly project: string
  /** The handle `reconnect` re-resolves for the current project. */
  readonly attached: SharedServerAttached
  readonly live: Live
  /** thread → session: what the daemon needs to run a thread's tools in this terminal's environment. */
  readonly binding: { readonly threadId: string; readonly runId: string | null } | undefined
  /** One connection per project touched: `/project` back to one reuses it. */
  readonly links: ReadonlyMap<string, Live>
}

/** The target `callGenerated` reaches the daemon with: its own address and token, no runtime needed to find them. The
 * address carries `?project=`, so a project-scoped operation (`agent.context`, `threads.tree`) finds its runtime. */
const remoteTarget = (live: Live) => ({ _tag: 'Remote', url: live.attached.url, token: live.attached.token }) as const

const isDisconnected = (cause: Cause.Cause<unknown>) => Option.exists(Cause.findErrorOption(cause), error => Predicate.isTagged(error, 'Disconnected'))

/** A reconnection that could not find a daemon is a transport failure, so every call site reports it the same way. */
const transportFailure = (failure: CliFailure) => new Disconnected({ message: `${failure.message}; ${failure.hint}` })

/** A connection that failed to open or rejected this terminal: in-process is the fallback, with a hint that names the log. */
const unreachable = (attached: SharedServerAttached, error: unknown) =>
  cliErrors.failure(
    `could not use the shared server: ${error instanceof Disconnected ? error.message : String(error)}`,
    `Read ${attached.slot.log} or \`notre server status\`, or set cli.sharedServer off to always run in-process.`,
    'server_unreachable',
  )

/** `exposedPlan` commands from the cached manifest: a thin client lists what the daemon exposes without booting to ask. */
const generatedCommands = exposedManifest.load({ mode: 'cached', boot: () => Effect.succeed([]) }).pipe(
  Effect.map(operations => exposedPlan.commands({ operations })),
  Effect.orElseSucceed((): ReadonlyArray<GeneratedCommand> => []),
)

/** The generated command a slash line names: the longest path its words start with. */
const commandOf = (commands: ReadonlyArray<GeneratedCommand>, words: ReadonlyArray<string>) =>
  commands
    .filter(command => command.path.every((segment, index) => words[index] === segment))
    .toSorted((left, right) => right.path.length - left.path.length)[0]

/**
 * Attaches this terminal to the slot `mode` allows and answers the loop's backend over it, or `none` when there is no
 * shared server to attach to (the in-process fallback then runs behind the same prompt). What it says while attaching
 * goes to the `Output` it runs under; the backend's own calls report to `out`, the terminal's.
 */
export const attachThin = Effect.fn('thin attach')(function* (options: {
  readonly env: Record.ReadonlyRecord<string, string | undefined>
  readonly mode: 'attach' | 'auto'
  readonly project: string
  readonly out: Output['Service']
}) {
  const notice = yield* Output
  const fs = yield* FileSystem.FileSystem
  const host = yield* Host
  const out = options.out
  const env = options.env
  const mode = options.mode
  const resolved = { value: options.project }
  const started = yield* sharedServer({ project: resolved.value, mode, env })
  if (Option.isNone(started)) return Option.none<ReplBackend>()
  const attached = started.value
  const build = yield* buildKey.pipe(Effect.mapError(cliErrors.renderError))
  const sessionEnv = Record.filter(env, (value): value is string => value !== undefined)
  const lock = yield* Semaphore.make(1)
  // `attach` answers with effects that still ask for the platform services it read: this terminal has them now, so every
  // call below hands them over once instead of carrying the requirement into the loop (which knows no such service).
  const platform = yield* Effect.context<SharedServerRequirements>()
  const provided = <A, E>(effect: Effect.Effect<A, E, SharedServerRequirements>): Effect.Effect<A, E> => effect.pipe(Effect.provide(platform))

  /** One connection plus the session it holds: the session lives as long as that connection. */
  const openInner = (project: string, server: SharedServerAttached): Effect.Effect<Live, CliFailure, SharedServerRequirements> =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const close = Scope.close(scope, Exit.void)
      return yield* Effect.gen(function* () {
        const client = yield* connect(`${server.server.url.replace(/^http/u, 'ws')}?project=${encodeURIComponent(project)}`, {
          token: server.token,
          provenToken: server.provenToken,
          client: { kind: 'cli', name: 'notre' },
        }).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provide(Socket.layerWebSocketConstructorGlobal),
          Effect.mapError(error => unreachable(server, error)),
        )
        const sessionId = yield* Deferred.make<string>()
        const dropped = yield* Ref.make(false)
        const connected = yield* Ref.make(false)
        // Held for this connection's lifetime: it carries this terminal's environment and owns the runs it starts, so the
        // daemon interrupts exactly those when it ends (plans/03-harness.md §2.6).
        yield* client.stream(serverSession, { cwd: project, project, env: sessionEnv, client: { pid: host.pid, build } }).pipe(
          Stream.tap(event => (event._tag === 'Attached' ? Effect.asVoid(Deferred.succeed(sessionId, event.sessionId)) : Ref.set(dropped, true))),
          Stream.runDrain,
          Effect.onError(() => Ref.set(dropped, true)),
          Effect.forkIn(scope),
        )
        // A drop is how a killed daemon shows up: the transport retries its own dead URL forever, so the next call
        // re-resolves the slot instead of waiting on it (§2.9, opencode `service.ts` reconnect).
        yield* client.status.pipe(
          Stream.runForEach(status =>
            status === 'connected'
              ? Ref.set(connected, true)
              : status === 'closed'
                ? Ref.set(dropped, true)
                : Effect.flatMap(Ref.get(connected), seen => (seen ? Ref.set(dropped, true) : Effect.void)),
          ),
          Effect.forkIn(scope),
        )
        const ready = yield* Deferred.await(sessionId).pipe(Effect.timeoutOption('10 seconds'))
        if (Option.isNone(ready)) return yield* Effect.fail(unreachable(server, 'the shared server did not answer the attach'))

        return { attached: server, client, sessionId: ready.value, dropped, close }
      }).pipe(
        // A terminal interrupted or failed while attaching owns no other way to close this connection: the caller's
        // cleanup covers only the connections it received.
        Effect.onError(() => close),
      )
    })

  const initial = yield* Effect.exit(provided(openInner(resolved.value, attached)))
  if (initial._tag === 'Failure') {
    const failure = attachFailureLine(initial.cause)
    yield* notice.status(`warning: shared server unavailable (${failure.message}); running in-process.`)
    yield* notice.status(`hint: ${failure.hint}`)
    return Option.none<ReplBackend>()
  }
  const state = yield* Ref.make<Hub>({
    project: resolved.value,
    attached,
    live: initial.value,
    binding: undefined,
    links: new Map(),
  })

  /** Switches this session to another project, reusing its connection when one was opened before. */
  const switchToInner = (project: string): Effect.Effect<Live, CliFailure, SharedServerRequirements> =>
    Semaphore.withPermit(
      lock,
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        if (project === current.project) return current.live
        const cached = current.links.get(project)
        if (cached !== undefined && !(yield* Ref.get(cached.dropped))) {
          yield* Ref.update(state, previous => ({ ...previous, project, live: cached, binding: undefined }))
          return cached
        }
        const server = yield* sharedServer({ project, mode, env })
        if (Option.isNone(server))
          return yield* Effect.fail(
            cliErrors.failure(
              `no shared server hosts ${project}`,
              'Start `notre` in that project once, or set cli.sharedServer off to always run in-process.',
              'server_unreachable',
            ),
          )
        const live = yield* openInner(project, server.value)
        yield* Ref.update(state, previous => ({
          ...previous,
          project,
          live,
          attached: server.value,
          binding: undefined,
          links: new Map(previous.links).set(project, live),
        }))

        return live
      }),
    )

  /** Re-resolves the slot (starting one under `auto`), opens a connection and rebinds the thread this session was on. */
  const reconnectInner = (project: string): Effect.Effect<Live, CliFailure, SharedServerRequirements> =>
    Semaphore.withPermit(
      lock,
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        if (!(yield* Ref.get(current.live.dropped))) return current.live
        const server = project === current.project ? yield* current.attached.reconnect : yield* sharedServer({ project, mode, env })
        if (Option.isNone(server))
          return yield* Effect.fail(
            cliErrors.failure(
              `the shared server for ${project} is gone`,
              'Your threads and runs are durable: start `notre` again (it starts a new server), or set cli.sharedServer off to run in-process.',
              'server_unreachable',
            ),
          )
        const live = yield* openInner(project, server.value)
        yield* current.live.close
        const binding = current.binding
        if (binding !== undefined && project === current.project) {
          const bound =
            binding.runId === null
              ? { sessionId: live.sessionId, thread: binding.threadId }
              : { sessionId: live.sessionId, thread: binding.threadId, runId: binding.runId }
          yield* live.client.invoke(serverBind, bound).pipe(Effect.ignore)
        }
        yield* Ref.update(state, previous => ({ ...previous, live, attached: server.value, links: new Map(previous.links).set(project, live) }))

        return live
      }),
    )

  const switchTo = (project: string): Effect.Effect<Live, CliFailure> => provided(switchToInner(project))
  const reconnect = (project: string): Effect.Effect<Live, CliFailure> => provided(reconnectInner(project))

  /** The connection calls run on: the current one, or a fresh one when it went away. */
  const liveNow: Effect.Effect<Live, Disconnected> = Effect.gen(function* () {
    const current = yield* Ref.get(state)
    if (!(yield* Ref.get(current.live.dropped))) return current.live
    return yield* reconnect(current.project).pipe(Effect.mapError(transportFailure))
  })

  /** Runs `use` on the current connection, reconnecting once when it went away before or during the call. */
  const withClient = <A, E>(use: (live: Live) => Effect.Effect<A, E>): Effect.Effect<A, E | ClientError> =>
    Effect.gen(function* () {
      const live = yield* liveNow
      const outcome = yield* Effect.exit(use(live))
      if (outcome._tag === 'Success') return outcome.value
      if (!isDisconnected(outcome.cause)) return yield* Effect.failCause(outcome.cause)
      return yield* use(yield* liveNow)
    })

  const calls: ReplCalls = {
    invoke: (operation, input) => withClient(live => live.client.invoke(operation, input)).pipe(Effect.mapError(cliErrors.renderError)),
    stream: (operation, input) => Stream.unwrap(Effect.map(liveNow, live => live.client.stream(operation, input))).pipe(Stream.mapError(cliErrors.renderError)),
    invokeEncoded: (operationId, input) => withClient(live => live.client.invokeById(operationId, input)).pipe(Effect.mapError(cliErrors.renderError)),
    streamEncoded: (operationId, input) =>
      Stream.unwrap(Effect.map(liveNow, live => live.client.stream(encodedOperation(operationId, 'subscription'), input))).pipe(
        Stream.mapError(cliErrors.renderError),
      ),
  }

  /**
   * Ends every connection this terminal opened, on the REPL's return (`/exit`, Ctrl-D, Ctrl-C twice) and on an
   * interrupt (SIGTERM): closing the scope stops the session and status streams and closes the socket, so the process
   * can exit. The daemon is untouched: it keeps serving every other terminal.
   */
  const closeAll = Effect.gen(function* () {
    const current = yield* Ref.get(state)
    yield* Effect.forEach(new Set([...current.links.values(), current.live]), live => live.close, { discard: true, concurrency: 'unbounded' })
  }).pipe(Effect.ignore)

  return Option.some<ReplBackend>({
    calls,
    close: closeAll,
    failed: Effect.never,
    slashFallback: words =>
      Effect.gen(function* () {
        const commands = yield* generatedCommands
        const command = commandOf(commands, words)
        if (command === undefined) {
          const handWritten = commandTable.some(entry => entry.path.split(' ').every((word, index) => words[index] === word))
          return yield* out.status(
            handWritten
              ? `/${words.join(' ')} is not available on the shared server; run \`notre ${shellQuote(words)}\` in a shell.`
              : `unknown command /${words.join(' ')}; /help lists what you can run.`,
          )
        }
        const argv = SlashArgv.parse({ command, words: words.slice(command.path.length) })
        if (argv === undefined)
          return yield* out.status(`usage: /${command.path.join(' ')} … (flags are --<name> <value>; --input <json> sets the whole input)`)
        const current = yield* Ref.get(state)
        yield* callGenerated({
          command,
          values: argv.values,
          positionals: argv.positionals,
          input: argv.input,
          yes: argv.yes,
          target: remoteTarget(current.live),
        })
      }).pipe(
        Effect.mapError(cliErrors.renderError),
        Effect.catch(error => out.status(`error: ${error.message}\nhint: ${error.hint}`)),
      ),

    runGenerated: call => Effect.flatMap(Ref.get(state), current => callGenerated({ ...call, target: remoteTarget(current.live) })),

    onThread: ({ threadId, project, runId }) =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        const live = project === current.project ? current.live : yield* switchTo(project)
        yield* Ref.update(state, previous => ({ ...previous, binding: { threadId, runId } }))
        const bound = runId === null ? { sessionId: live.sessionId, thread: threadId } : { sessionId: live.sessionId, thread: threadId, runId }
        yield* live.client.invoke(serverBind, bound)
      }).pipe(Effect.catch(error => out.status(`warning: could not bind the thread to this terminal (${String(error)})`))),

    onProjectSwitch: path_ =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        if (path_ === undefined) {
          const info = yield* sharedServerSlots.daemonInfo({ url: current.live.attached.server.url, token: current.live.attached.token })
          if (Option.isNone(info)) return yield* Effect.as(out.status('[the shared server did not answer: cannot list its projects]'), Option.none<string>())
          yield* out.line(`projects hosted by the shared server (pid ${info.value.pid}):`)
          for (const project of info.value.projects)
            yield* out.line(`${project.project === current.project ? '*' : ' '} ${project.project}\t${project.sessions} session(s)`)
          return Option.none<string>()
        }
        const real = yield* fs.realPath(path_).pipe(Effect.option)
        if (Option.isNone(real)) return yield* Effect.as(out.status(`${path_} is not a folder`), Option.none<string>())
        if (real.value === current.project) return yield* Effect.as(out.status(`[already in ${real.value}]`), Option.none<string>())
        return yield* switchTo(real.value).pipe(
          Effect.as(Option.some(real.value)),
          Effect.catch(error => Effect.as(out.status(`error: ${error.message}\nhint: ${error.hint}`), Option.none<string>())),
        )
      }),

    onDetach: Effect.gen(function* () {
      const current = yield* Ref.get(state)
      yield* current.live.client.invoke(serverDetach, { sessionId: current.live.sessionId })

      return true
    }).pipe(Effect.orElseSucceed(() => false)),
  })
})
