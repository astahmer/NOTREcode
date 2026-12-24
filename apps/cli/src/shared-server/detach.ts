import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { Host } from '@notrecode/host'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { Config, Deferred, Effect, FileSystem, Option, Path, Record, Schema, Stdio, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { cliErrors, type CliFailure } from '../errors.ts'
import { Output } from '../output.ts'
import { projectPath } from '../project.ts'
import { type SharedServerRequirements, sharedServerSlots } from './attach.ts'
import { buildKey } from './build-id.ts'
import { envKey } from './environment.ts'
import { serverBind, serverDetach, serverSession } from './server-plugin.ts'
import { homeKey, listSlots } from './slot.ts'

/**
 * `notre -p "<prompt>" --detach` (VISION 6.10, plans/03-harness.md "Shared kernel for terminal sessions"): the one-shot
 * command submits its turn to the running shared server through the same door the thin REPL uses, then exits. The daemon
 * owns the run from that moment — the session detaches before the command returns, so its exit interrupts nothing — and
 * the command prints the thread id plus how to follow it.
 *
 * It never starts a server of its own: a one-shot command that did would leave a daemon behind for one turn. Without a
 * reachable server the refusal names the one next step (`notre server restart`; `notre serve` is the web transport and
 * publishes no slot), and dropping the flag runs the turn in-process as before.
 */

/**
 * The shared server is a core seam and names no plugin (`apps/cli/test/core-imports.test.ts`): the turn's operations
 * are called by id, and only the fields this command reads are decoded.
 */
const ThreadRef = Schema.Struct({ id: Schema.String })
const ThreadPage = Schema.Struct({ threads: Schema.Array(ThreadRef) })
const RunStarted = Schema.Struct({ runId: Schema.String })

const call = <S extends Schema.Top>(client: TransportClient, operation: string, input: Schema.Json, output: S) =>
  client.invokeById(operation, input).pipe(Effect.flatMap(Schema.decodeUnknownEffect(output)))

/** One server a detached turn may be submitted to: the project's door and the token it answers to. */
interface DetachedServer {
  readonly url: string
  readonly token: string
  readonly provenToken: Effect.Effect<Option.Option<string>>
}

export interface DetachOptions {
  /** The turn's message, read by the caller the same way `-p` reads it (argument or stdin). */
  readonly prompt: string
  /** The title a new thread gets: the caller derives it from the prompt, since this core seam names no plugin. */
  readonly title: string
  /** `--resume <threadId>`; `''` means the most recent thread (the picker's place, without a terminal to pick on). */
  readonly thread: string | undefined
  readonly continueLast: boolean
  readonly agent: string | undefined
  readonly model: string | undefined
}

/** This process's environment, with the Config service's answers on top: the same layout the thin REPL hands a session. */
const processEnvironment = Effect.gen(function* () {
  const host = yield* Host
  const env = { ...(yield* host.env) }
  const configuredHome = yield* Config.option(Config.String('NOTRECODE_HOME'))
  const configuredUserHome = yield* Config.option(Config.String('HOME'))

  if (Option.isSome(configuredHome)) env.NOTRECODE_HOME = configuredHome.value
  if (Option.isSome(configuredUserHome)) env.HOME = configuredUserHome.value
  return env
})

/** The live daemon of this exact build on this home, or the refusal: a one-shot command starts none. */
const findServer = (options: {
  readonly project: string
  readonly env: Record.ReadonlyRecord<string, string | undefined>
}): Effect.Effect<DetachedServer, CliFailure, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const host = yield* Host
    const path = yield* Path.Path
    const home = installationHomeOf({ env: options.env, path })
    if (home === undefined)
      return yield* cliErrors.failure(
        '--detach needs a shared server, and neither NOTRECODE_HOME nor HOME names an installation home',
        'Start one with `notre server restart`, or drop --detach to run the turn in this process.',
        'server_unreachable',
      )
    const build = yield* buildKey
    const key = yield* homeKey(home)
    const environmentKey = yield* envKey({ key, env: options.env })
    const slots = yield* listSlots({ home, envKey: environmentKey })
    // Newest first: a newer daemon of the same build owns the home when two answered.
    const mine = slots.filter(slot => slot.server.build === build).sort((left, right) => right.server.startedAt - left.server.startedAt)
    for (const slot of mine) {
      // A dead daemon's port may belong to another program by now.
      if (!(yield* host.isAlive(slot.server.pid))) continue
      const probed = yield* sharedServerSlots.probe(slot)
      if (probed._tag === 'busy') {
        yield* sharedServerSlots.waitOut(slot)
        return yield* findServer(options)
      }
      if (probed._tag === 'unproven') return yield* Effect.fail(sharedServerSlots.unproven(slot.server))
      if (probed._tag === 'ready')
        return {
          url: `${slot.server.url.replace(/^http/u, 'ws')}?project=${encodeURIComponent(options.project)}`,
          token: probed.token,
          provenToken: sharedServerSlots.provenToken({ url: slot.server.url, token: probed.token }),
        }
    }
    return yield* cliErrors.failure(
      '--detach needs a running shared server, and none answers on this machine',
      'Start one with `notre server restart`, then run the command again; drop --detach to run the turn in this process.',
      'server_unreachable',
    )
  }).pipe(Effect.mapError(cliErrors.renderError))

/** The thread this turn posts to: `--resume`, `-c` (latest in the project), or a new one titled from the prompt. */
const threadFor = (client: TransportClient, options: Pick<DetachOptions, 'thread' | 'continueLast' | 'title'> & { readonly project: string }) =>
  Effect.gen(function* () {
    if (options.thread !== undefined && options.thread.length > 0) return yield* call(client, 'threads.get', { thread: options.thread }, ThreadRef)
    if (options.continueLast || options.thread === '') {
      const page = yield* call(client, 'threads.list', { project: options.project, limit: 1 }, ThreadPage)
      const [latest] = page.threads
      if (latest === undefined)
        return yield* cliErrors.failure(
          `no thread in ${options.project} to continue`,
          'Drop -c to start a new thread, or pass --resume <threadId> (`notre threads list`).',
          'not_found',
        )
      return latest
    }
    return yield* call(client, 'threads.create', { title: options.title, project: options.project }, ThreadRef)
  }).pipe(Effect.mapError(cliErrors.renderError))

/** Opens the session the turn is bound to, so its tools run in this terminal's environment. */
const openSession = Effect.fn('detached session open')(function* (
  client: TransportClient,
  options: { readonly project: string; readonly env: Record.ReadonlyRecord<string, string>; readonly build: string },
) {
  const host = yield* Host
  // Attached carries the session id; a stream that ends or fails before it settles the deferred with `undefined`.
  const attached = yield* Deferred.make<string | undefined>()
  yield* client
    .stream(serverSession, { cwd: options.project, project: options.project, env: options.env, client: { pid: host.pid, build: options.build } })
    .pipe(
      Stream.runForEach(event => (event._tag === 'Attached' ? Effect.asVoid(Deferred.succeed(attached, event.sessionId)) : Effect.void)),
      Effect.catchCause(() => Effect.asVoid(Deferred.succeed(attached, undefined))),
      Effect.ensuring(Effect.ignore(Deferred.succeed(attached, undefined))),
      Effect.forkScoped,
    )
  // A project's first attach boots its runtime, so the wait is generous; a daemon draining refuses, which settles at once.
  const sessionId = yield* Deferred.await(attached).pipe(Effect.timeoutOption('30 seconds'))
  if (Option.isNone(sessionId))
    return yield* cliErrors.failure(
      'the shared server did not attach this terminal',
      'Check `notre server status`, or restart it with `notre server restart`.',
      'server_unreachable',
    )
  if (sessionId.value === undefined)
    return yield* cliErrors.failure(
      'the shared server refused this terminal’s session',
      'Check `notre server status`; a draining server takes no new turn, so run `notre server restart`.',
      'server_unreachable',
    )

  return sessionId.value
})

/**
 * Submits the turn and returns: the run keeps its own lease on the daemon, and `server.detach` records that this
 * terminal's end must not interrupt it.
 */
const submit = (client: TransportClient, options: { readonly sessionId: string; readonly threadId: string; readonly turn: DetachOptions }) =>
  Effect.gen(function* () {
    yield* client.invokeById('messages.send', { thread: options.threadId, parts: [{ _tag: 'Text', text: options.turn.prompt }] })
    const started = yield* call(
      client,
      'agent.run',
      {
        threadId: options.threadId,
        wait: false,
        ...(options.turn.agent === undefined ? {} : { agent: options.turn.agent }),
        ...(options.turn.model === undefined ? {} : { model: options.turn.model }),
      },
      RunStarted,
    )
    // Bound with the run it starts, so the daemon knows whose end would cancel it — `server.detach` empties that list.
    yield* client.invoke(serverBind, { sessionId: options.sessionId, thread: options.threadId, runId: started.runId })
    yield* client.invoke(serverDetach, { sessionId: options.sessionId })

    return started
  }).pipe(Effect.mapError(cliErrors.renderError))

/** `--detach` on a one-shot prompt: hand the turn to the running server, print the thread, and exit. */
export const detachTurn = (options: DetachOptions): Effect.Effect<void, CliFailure, SharedServerRequirements> =>
  Effect.gen(function* () {
    const out = yield* Output
    const fs = yield* FileSystem.FileSystem
    const project = yield* projectPath
    const resolved = yield* fs.realPath(project).pipe(Effect.option)
    if (Option.isNone(resolved))
      return yield* cliErrors.failure(`${project} is not a directory`, 'Run `notre` from the project the turn works in.', 'invalid_value')
    const env = yield* processEnvironment
    const server = yield* findServer({ project: resolved.value, env })
    const build = yield* buildKey
    const sessionEnv = Record.filter(env, (value): value is string => value !== undefined)
    const submitted = yield* Effect.scoped(
      Effect.gen(function* () {
        const client = yield* connect(server.url, {
          token: server.token,
          provenToken: server.provenToken,
          client: { kind: 'cli', name: 'notre' },
          openTimeout: '30 seconds',
        }).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal), Effect.mapError(cliErrors.renderError))
        const sessionId = yield* openSession(client, { project: resolved.value, env: sessionEnv, build })
        const thread = yield* threadFor(client, { thread: options.thread, continueLast: options.continueLast, project: resolved.value, title: options.title })
        // Bound before the message, so a tool that reads its environment finds this terminal's.
        yield* client.invoke(serverBind, { sessionId, thread: thread.id }).pipe(Effect.ignore)
        const started = yield* submit(client, { sessionId, threadId: thread.id, turn: options })

        return { threadId: thread.id, runId: started.runId }
      }),
    )
    yield* out.line(`thread ${submitted.threadId}`)
    yield* out.status(`[detached: the turn runs on the shared server as run ${submitted.runId}; follow it with \`notre threads tail ${submitted.threadId}\`]`)
  }).pipe(Effect.mapError(cliErrors.renderError))

/** The prompt of `notre -p --detach`: the argument, or stdin when it is `-` or missing and stdin is not a terminal. */
const readPrompt = Effect.fn('detached prompt read')(function* (prompt: string | undefined) {
  if (prompt !== undefined && prompt !== '-') return prompt
  const stdio = yield* Stdio.Stdio
  if (prompt === undefined && (yield* stdio.stdinIsTerminal))
    return yield* cliErrors.failure(
      'no prompt: -p needs the prompt as an argument or on stdin',
      'Run `notre -p "<prompt>" --detach`, or pipe it: `printf "<prompt>" | notre -p --detach`.',
      'missing_required',
    )
  const text = yield* Stream.mkString(Stream.decodeText(stdio.stdin)).pipe(
    Effect.mapError(error => cliErrors.failure(`stdin could not be read: ${error.message}`, 'Pass the prompt as an argument instead.')),
  )
  if (text.trim().length === 0)
    return yield* cliErrors.failure('the prompt on stdin is empty', 'Pipe a non-empty prompt, or pass it as an argument.', 'missing_required')

  return text
})

/** A new thread's title from the prompt: its first non-empty line, cut to 80 characters (this core seam names no plugin). */
const titleOf = (prompt: string): string => {
  const line = (prompt.split('\n').find(candidate => candidate.trim() !== '') ?? '').replace(/\s+/gu, ' ').trim()
  if (line === '') return 'untitled'
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

/** `notre -p "<prompt>" --detach`: read the prompt as `-p` does, then hand the turn to the shared server. */
export const detachPrompt = (options: Omit<DetachOptions, 'prompt' | 'title'> & { readonly prompt: string | undefined }) =>
  Effect.flatMap(readPrompt(options.prompt), prompt =>
    detachTurn({ prompt, title: titleOf(prompt), thread: options.thread, continueLast: options.continueLast, agent: options.agent, model: options.model }),
  )

export const detach = { turn: detachTurn, findServer }
