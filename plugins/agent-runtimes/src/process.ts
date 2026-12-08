import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Kernel, type InvokeError } from '@maocode/kernel'
import { makeOscScanner, type TerminalNotification } from '@maocode/inbox/osc'
import { shellEnvironment } from '@maocode/tools-core/contracts'
import { Secrets } from '@maocode/runtime-contracts/secrets'
import { Host } from '@maocode/host'
import { Cause, Effect, type FileSystem, Option, type Path, PlatformError, Queue, Redacted, Ref, type Schema, Stream } from 'effect'
import {
  ExternalAgentFailure,
  type ExternalEvent,
  type ExternalImage,
  type ExternalProtocol,
  type ExternalReasoningEffort,
  type McpGatewayServer,
} from '@maocode/agent-runtime-contracts'
import { KeeperClient } from './keeper/client.ts'
import { KeeperTurns } from './keeper/turns.ts'
import type { KeeperRecord } from './keeper/wire.ts'
import { terminalEvents } from './protocol-commandcode.ts'

/** stderr kept for the run's reason line: enough for the CLI's own error, never the whole transcript. */
const stderrLines = 20

const tail = (lines: ReadonlyArray<string>) => lines.slice(-stderrLines).join('\n')

/** A CLI this runtime started: how to stop it, and its process id on this machine. */
export interface StartedCli {
  readonly kill: Effect.Effect<void>
  readonly pid: number | null
  /** A keeper owns the CLI: it outlives this server, so no ledger may stop it at the next boot. */
  readonly kept?: boolean | undefined
}

/** Runs the CLI under a keeper (`keeper/`): a server handing its port over then detaches from the turn instead of ending it. */
export interface KeeperOptions {
  readonly home: string
  readonly runId: string
  readonly account: string | null
  /** Directories made for this CLI that the keeper removes once it ended (pictures, an instructions scope). */
  readonly cleanup: ReadonlyArray<string>
  readonly attachTimeoutMs: number
  /** The keeper a previous server left for this run: re-attach to it instead of starting a CLI. */
  readonly existing?: KeeperRecord | undefined
}

export interface ProcessRequest<E> {
  readonly binary: string
  /** Extra arguments from the runtime settings, before the protocol's own flags. */
  readonly extraArgs: ReadonlyArray<string>
  readonly cwd: string
  /** Selects the account's CLI profile: a string sets a variable, null removes an inherited one. */
  readonly environment: Readonly<Record<string, string | null>>
  readonly protocol: ExternalProtocol
  readonly prompt: string
  readonly sessionId: string | null
  /** The model the runtime asks for; the CLI's own default when null. */
  readonly model: string | null
  /** The directory the CLI writes its report to (`protocol.report.flag`), or null when it reports nothing. */
  readonly exportDir: string | null
  /** The thread's approval mode lets tools run unasked; see `ExternalProtocolArgs.fullAccess`. */
  readonly fullAccess: boolean
  /** maocode's MCP server for this CLI (`ExternalProtocolArgs.mcpGateway`); only a turn on this machine is handed one. */
  readonly mcpGateway?: McpGatewayServer | undefined
  /** The pictures a protocol with `images` receives; only a turn on this machine has them written to its workspace. */
  readonly images?: ReadonlyArray<ExternalImage> | undefined
  /** The projects a person added, which this CLI may reach beside its working directory (`ExternalProtocolArgs.directories`). */
  readonly directories?: ReadonlyArray<string> | undefined
  /**
   * Asks the person about one call the CLI wants to make, on the run's approval card, and answers whether it may run.
   * Absent on a full-access thread, and for a CLI with no way to ask mid-turn.
   */
  readonly askPermission?: ((request: PermissionRequest) => Effect.Effect<boolean>) | undefined
  /** With `askPermission`: the thread's mode lets file edits run unasked (`auto-edit`), so only commands ask. */
  readonly editsAllowed?: boolean
  /** The reasoning effort the turn asks for (`ExternalProtocolArgs.effort`); the CLI's own default when null or absent. */
  readonly effort?: ExternalReasoningEffort | null
  /** Registers the way to stop the CLI and its process id (null when it runs on another machine), before it can produce output. */
  readonly register: (started: StartedCli) => void
  /** Drops the registration when the process scope closes, however it ended. */
  readonly unregister: () => void
  readonly onEvents: (events: ReadonlyArray<ExternalEvent>) => Effect.Effect<void, E>
  /** Events of lines an earlier server already handled (a re-attached keeper): rebuild the turn's state, repeat no effect. */
  readonly onReplayed?: ((events: ReadonlyArray<ExternalEvent>) => Effect.Effect<void, E>) | undefined
  readonly keeper?: KeeperOptions | undefined
  /** Terminal notification escapes (OSC 9/99/777) the CLI printed; they are removed from the lines it parses. */
  readonly onNotifications?: (found: ReadonlyArray<TerminalNotification>) => Effect.Effect<void>
}

/**
 * A runtime whose shell environment cannot be read must not run the CLI with an environment nobody described. The hint
 * names the plugin that answers it, so the caller can fix the profile instead of guessing.
 */
const environmentUnresolved = (error: InvokeError) =>
  new ExternalAgentFailure({
    message: `the environment for the CLI could not be read from shell.environment (${error._tag})`,
    hint: 'Load the tools-core plugin in this runtime: it provides shell.environment, which names the environment a CLI turn starts from.',
  })

const secretPrefix = 'secret:'

/**
 * The account's profile variables, with every `secret:ALIAS` reference resolved here, at spawn: the value exists in this
 * child's environment only, never in the lease, the run's journal, a span, a thread message or a worker's copy of the
 * request (which carries the reference). A reference that cannot be resolved fails the turn instead of starting a CLI
 * with no credential.
 */
const resolveProfile = (environment: Readonly<Record<string, string | null>>) =>
  Effect.gen(function* () {
    const resolved: Record<string, string | undefined> = {}
    const secrets = yield* Effect.serviceOption(Secrets)
    for (const [name, value] of Object.entries(environment)) {
      if (value === null || !value.startsWith(secretPrefix)) {
        resolved[name] = value ?? undefined
        continue
      }
      if (Option.isNone(secrets))
        return yield* new ExternalAgentFailure({
          message: `${name} names ${value}, and no Secrets service is loaded to resolve it`,
          hint: 'Load a profile that provides Secrets (the runtime provides one at boot): a variable holding a reference cannot be passed to a CLI as it is.',
        })
      const found = yield* secrets.value.resolve(value).pipe(Effect.mapError(error => new ExternalAgentFailure({ message: error.message, hint: error.hint })))
      resolved[name] = Redacted.value(found)
    }
    return resolved
  })

/** This process's environment without the unset entries a snapshot may hold. */
const inherited = (env: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(Object.entries(env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value] as const])))

/**
 * The environment a CLI child gets: the caller's terminal variables, the account profile over them, and the MCP gateway's
 * last. A profile variable set to `null` **clears** the caller's copy of it (the Claude profile drops an inherited API key
 * that would bill the API instead of the subscription), so the cleared name leaves the map: the child's environment Schema
 * takes strings, and an `undefined` value fails the spawn instead of clearing the variable (an adopted Claude profile made
 * every turn a SchemaError, measured 2026-12-08).
 */
export const spawnEnvironment = (input: {
  readonly environment: Readonly<Record<string, string | null>>
  readonly profile: Readonly<Record<string, string | undefined>>
  readonly terminal: Readonly<Record<string, string | undefined>> | undefined
  readonly gateway: Readonly<Record<string, string>>
}): Record<string, string> => {
  const layers = [input.terminal ?? {}, input.profile, input.gateway]
  const cleared = new Set(Object.entries(input.environment).flatMap(([name, value]) => (value === null ? [name] : [])))
  return Object.fromEntries(
    layers.flatMap(layer => Object.entries(layer)).flatMap(([name, value]) => (value === undefined || cleared.has(name) ? [] : [[name, value] as const])),
  )
}

/** One call a CLI asks permission for mid-turn: the row's call id, tool name and what the call would do. */
export interface PermissionRequest {
  readonly callId: string
  readonly tool: string
  readonly input: Schema.Json
}

/**
 * Spawns one CLI turn in the workspace and reads its newline-delimited JSON stdout. The process is spawned detached
 * (Effect's default on non-Windows), so `kill` takes the whole group down with it.
 */
export const runExternalProcess = <E>(
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  request: ProcessRequest<E>,
): Effect.Effect<
  { readonly exitCode: number | null; readonly signal: string | null; readonly stderr: string; readonly unhandledLines: number; readonly events: number },
  E | ExternalAgentFailure,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.scoped(
    Effect.gen(function* () {
      const images = request.images ?? []
      const stdin = request.protocol.stdin(request.prompt, images)
      // A CLI that asks permission on its stdin, on a turn someone can answer: its stdin stays open for the answers.
      const ask = request.askPermission
      const prompt = ask === undefined || stdin === null ? undefined : request.protocol.permissionPrompt
      const args = request.protocol.args({
        prompt: request.prompt,
        sessionId: request.sessionId,
        fullAccess: request.fullAccess,
        model: request.model,
        exportDir: request.exportDir,
        mcpGateway: request.mcpGateway ?? null,
        images,
        directories: request.directories,
        effort: request.effort ?? null,
        asks: prompt === undefined ? null : request.editsAllowed === true ? 'commands' : 'all',
      })
      // The account's profile variables select its CLI session; the base is the calling thread's terminal environment, so
      // a shared server runs this CLI with the terminal that started the turn, not with its own allowlist alone. The lease
      // is applied last, so a credential in that terminal (or in this process's own environment) can never outrank the one
      // the account names.
      const terminal = yield* Effect.gen(function* () {
        const kernel = yield* Effect.serviceOption(Kernel)
        if (Option.isNone(kernel)) return undefined
        if (Option.isNone(yield* Effect.option(kernel.value.operation(shellEnvironment.id)))) return undefined
        return (yield* kernel.value.invoke(shellEnvironment, {}).pipe(Effect.mapError(environmentUnresolved))).env
      })
      const profile = yield* resolveProfile(request.environment)
      const gateway =
        request.mcpGateway == null || request.protocol.gatewayEnvironment === undefined ? {} : request.protocol.gatewayEnvironment(request.mcpGateway)
      const environment = spawnEnvironment({ environment: request.environment, profile, terminal, gateway })
      const encoder = new TextEncoder()
      const answers = yield* Queue.unbounded<string, Cause.Done>()
      const turnEnded = prompt?.turnEnds()
      const stderr = yield* Ref.make<ReadonlyArray<string>>([])
      const unhandled = yield* Ref.make(0)
      const seen = yield* Ref.make(0)
      /** The event that closes this protocol's turn (`terminalEvents`), or undefined for one whose stream has no such line. */
      const closing = terminalEvents.get(request.protocol.id)
      const answered = yield* Ref.make(false)
      const handleLine = (line: string, replay = false) =>
        Effect.gen(function* () {
          if (prompt !== undefined && ask !== undefined) {
            const asked = prompt.request(line)
            if (Option.isSome(asked)) {
              // The CLI waits on this answer: the person decides on the run's approval card.
              const allowed = yield* ask({ callId: asked.value.callId, tool: asked.value.tool, input: asked.value.input })
              yield* Queue.offer(answers, prompt.answer(asked.value, allowed))
              return
            }
            if (turnEnded?.(line) === true) yield* Queue.end(answers)
          }
          const parsed = request.protocol.parseLine(line)
          if (parsed._tag === 'None') {
            yield* Ref.update(unhandled, count => count + 1)
            return
          }
          yield* Ref.update(seen, count => count + 1)
          if (closing !== undefined && parsed.value.some(event => event._tag === closing)) yield* Ref.set(answered, true)
          if (!replay) return yield* request.onEvents(parsed.value)
          if (request.onReplayed !== undefined) yield* request.onReplayed(parsed.value)
        })
      /** Text without notification escapes; a sequence split across chunks is held until it completes. */
      const withoutEscapes = (text: Stream.Stream<string, PlatformError.PlatformError>) => {
        const scanner = makeOscScanner()
        return text.pipe(
          Stream.mapEffect(chunk => {
            const result = scanner.push(chunk)
            const notify = request.onNotifications
            return result.notifications.length === 0 || notify === undefined
              ? Effect.succeed(result.text)
              : Effect.as(notify(result.notifications), result.text)
          }),
          Stream.concat(Stream.suspend(() => Stream.make(scanner.flush()))),
        )
      }
      const drain = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
        stream.pipe(
          Stream.decodeText(),
          withoutEscapes,
          Stream.splitLines,
          Stream.runForEach(handleLine),
          Effect.catchIf(PlatformError.isPlatformError, error =>
            Effect.logWarning('the external agent output could not be read; continuing with the exit code', { error: error.message }),
          ),
        )
      const direct = Effect.gen(function* () {
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(request.binary, [...request.extraArgs, ...args], {
              cwd: request.cwd,
              // PWD too: a CLI that reads PWD instead of its own cwd (opencode does) would otherwise start in the terminal's
              // directory. No account profile names it: a profile selects a login, never a directory.
              env: { ...environment, PWD: request.cwd },
              stdin: stdin === null ? 'ignore' : 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
              extendEnv: terminal === undefined,
              forceKillAfter: '1 second',
            }),
          )
          .pipe(
            Effect.mapError(
              error =>
                new ExternalAgentFailure({
                  message: `could not start ${request.binary}: ${error.message}`,
                  hint: `Install it and make sure "${request.binary}" is on PATH, or point the runtime at it with { binary: "/absolute/path" }.`,
                }),
            ),
          )
        request.register({ kill: Effect.ignore(handle.kill()), pid: handle.pid })
        yield* Effect.addFinalizer(() => Effect.sync(request.unregister))
        if (stdin !== null && prompt !== undefined) {
          yield* Queue.offer(answers, stdin)
          yield* Effect.forkScoped(
            Stream.run(Stream.fromQueue(answers).pipe(Stream.map(line => encoder.encode(line))), handle.stdin).pipe(
              Effect.catchIf(PlatformError.isPlatformError, error =>
                Effect.logWarning('the external agent closed its input while it could still ask; reading what it produced', { error: error.message }),
              ),
            ),
          )
        }
        if (stdin !== null && prompt === undefined) {
          yield* Stream.run(Stream.make(encoder.encode(stdin)), handle.stdin).pipe(
            Effect.catchIf(PlatformError.isPlatformError, error =>
              Effect.logWarning('the external agent closed its input before the prompt was written; reading what it produced', {
                error: error.message,
              }),
            ),
          )
        }
        const collectStderr = handle.stderr.pipe(
          Stream.decodeText(),
          withoutEscapes,
          Stream.splitLines,
          Stream.runForEach(line => Ref.update(stderr, lines => [...lines, line].slice(-stderrLines))),
          Effect.catchIf(PlatformError.isPlatformError, error =>
            Effect.logDebug('the external agent stderr could not be drained; the exit code still decides the outcome', { error: error.message }),
          ),
        )
        const exited = handle.exitCode.pipe(
          Effect.map(exitCode => ({ exitCode: Number(exitCode), signal: null })),
          // A signal death (agent.interrupt killed the group) is an outcome, not a crash: the run decides what it means.
          Effect.catchIf(PlatformError.isPlatformError, error => Effect.succeed({ exitCode: null, signal: error.message })),
        )
        const [exit] = yield* Effect.all([exited, drain(handle.stdout), collectStderr], { concurrency: 'unbounded' })
        return exit
      })
      /**
       * The keeper path: start one for this turn (or re-attach to the one a previous server left), follow its lines in
       * order, and on leaving the scope stop the CLI unless this server handed the turn over.
       */
      const kept = (keeper: KeeperOptions) =>
        Effect.gen(function* () {
          const host = yield* Host
          // A keeper does not inherit this process: the variables a direct spawn would have extended go along explicitly.
          const base = terminal === undefined ? inherited(yield* host.env) : {}
          const record =
            keeper.existing ??
            (yield* KeeperClient.start(spawner, {
              home: keeper.home,
              runId: keeper.runId,
              binary: request.binary,
              args: [...request.extraArgs, ...args],
              cwd: request.cwd,
              // A profile variable set to null (`ANTHROPIC_API_KEY` on a subscription account) means "unset": the keeper
              // starts its CLI without extending its own environment, so leaving the name out removes it, and the spec's
              // Schema takes strings only (an undefined there failed every Claude turn).
              env: inherited({ ...base, ...environment, PWD: request.cwd }),
              stdin,
              owner: { home: keeper.home, pid: host.pid },
              attachTimeoutMs: keeper.attachTimeoutMs,
              cleanup: [...keeper.cleanup],
              account: keeper.account,
            }))
          KeeperTurns.hold(keeper.runId)
          const kill = yield* Ref.make<Effect.Effect<void>>(Effect.void)
          const ended = yield* Ref.make(false)
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              const handedOver = KeeperTurns.handedOver(keeper.runId)
              KeeperTurns.release(keeper.runId)
              if (!handedOver && !(yield* Ref.get(ended))) yield* yield* Ref.get(kill)
            }),
          )
          const scanner = makeOscScanner()
          const result = yield* KeeperClient.attach({
            record,
            onAttached: attached =>
              Effect.andThen(
                Ref.set(kill, attached.kill),
                Effect.sync(() => request.register({ kill: attached.kill, pid: attached.childPid, kept: true })),
              ),
            onLine: line =>
              Effect.gen(function* () {
                const scanned = scanner.push(`${line.text}\n`)
                const notify = request.onNotifications
                if (!line.replay && scanned.notifications.length > 0 && notify !== undefined) yield* notify(scanned.notifications)
                const parts = scanned.text.split('\n')
                // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- lines are applied in stream order
                for (const part of parts.slice(0, -1)) yield* handleLine(part, line.replay)
              }),
          })
          yield* Ref.set(ended, true)
          yield* Ref.update(stderr, lines => [...lines, ...result.stderr.split('\n').filter(each => each !== '')].slice(-stderrLines))
          return { exitCode: result.exitCode, signal: result.signal }
        })
      const exit = request.keeper === undefined ? yield* direct : yield* kept(request.keeper)
      const unhandledLines = yield* Ref.get(unhandled)
      const events = yield* Ref.get(seen)
      // A CLI that reports its whole turn on one final line produces no answer when that line never arrives: a run that
      // exits cleanly after only frames (or after text this protocol cannot read) is a failure with the way out, not a
      // turn that completed with nothing.
      if (closing !== undefined && exit.signal === null && exit.exitCode === 0 && !(yield* Ref.get(answered)))
        return yield* new ExternalAgentFailure({
          message: `the ${request.protocol.id} stream ended without its ${closing} line, so this turn has no answer: ${unhandledLines} line(s) were not in this protocol's shape and ${events} were (${request.binary} -p <prompt> --output-format json)`,
          hint: `Check that the installed ${request.binary} supports \`-p --output-format json\` (npm i -g command-code@latest installs the release this runtime was written against), then retry agent.run.`,
        })
      return {
        exitCode: exit.exitCode,
        signal: exit.signal,
        stderr: tail(yield* Ref.get(stderr)),
        unhandledLines,
        events,
      }
    }),
  ).pipe(Effect.withSpan('agent external process', { attributes: { binary: request.binary } }))
