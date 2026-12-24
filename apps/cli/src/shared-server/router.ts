import { Cause, Effect, Exit, FileSystem, Option, Path, Schema, type Scope } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { HealthProof } from '@notrecode/transport/health'
import { ProjectRefused, type ProjectRuntimesShape, type ProjectRuntimeServices } from './projects.ts'
import { type HandOver, HandOverInput } from './handover.ts'
import type { ServerInfo } from './server-plugin.ts'

/** `?project=<absolute path>`: every project request names the runtime that serves it. */
const projectOf = (url: string): string | undefined => {
  const requested = new URL(url, 'http://127.0.0.1').searchParams.get('project')
  return requested === null || requested.trim() === '' ? undefined : requested
}

const respond = (status: number, body: Schema.Json) => HttpServerResponse.jsonUnsafe(body, { status })

const missingProject = respond(400, { error: 'missing ?project=<absolute path>', hint: 'connect with ?project=<path>' })

const statusOf = (error: ProjectRefused): number => {
  switch (error.reason) {
    case 'over-cap':
      return 503
    case 'not-hosted':
      return 404
    case 'invalid-project':
      return 400
    case 'boot-failed':
      return 500
  }
}

const refusal = (cause: Cause.Cause<ProjectRefused>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () =>
      respond(500, {
        error: 'the shared server could not start that project',
        hint: 'Run `notre` in the project directory to see the configuration error, or set cli.sharedServer off to run in-process.',
      }),
    onSome: error => respond(statusOf(error), { error: error.message, hint: error.hint }),
  })

/**
 * Resolves the project a request names: a project path is untrusted client input, so it must be absolute, exist and be
 * a directory (never boot a runtime for a file), and it is canonicalized so two spellings share one runtime.
 */
const canonicalProject = Effect.fn('canonical project')(function* (requested: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const refuse = (message: string) =>
    new ProjectRefused({
      reason: 'invalid-project',
      message,
      hint: 'Send ?project=<absolute path of a directory>; the shared server boots a runtime per project it hosts.',
    })
  if (!path.isAbsolute(requested)) return yield* refuse(`${requested} is not an absolute path`)
  const resolved = yield* fs.realPath(requested).pipe(Effect.mapError(() => refuse(`${requested} does not exist`)))
  const info = yield* fs.stat(resolved).pipe(Effect.mapError(() => refuse(`${requested} cannot be read`)))
  if (info.type !== 'Directory') return yield* refuse(`${requested} is a ${info.type}, not a directory`)

  return resolved
})

/** The daemon-level operations a command with no project of its own may call: `notre server status|stop|restart|reload|unload`, and a newer server. */
const daemonOperations = new Set(['server.info', 'server.drain', 'server.handover', 'server.reload', 'server.unload'])

const ReloadInput = Schema.Struct({ project: Schema.String, now: Schema.optionalKey(Schema.Boolean) })
const UnloadInput = Schema.Struct({ project: Schema.String })

const bearer = (header: string | undefined) => (header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined)

const bodyOf = (request: HttpServerRequest.HttpServerRequest) =>
  request.text.pipe(
    Effect.map(text => Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text)),
    Effect.orElseSucceed(() => Option.none()),
  )

const invalidBody = (operation: string) =>
  respond(400, {
    error: `${operation} needs a JSON body`,
    hint: 'Send { "project": "<absolute path>" } (and "now": true for a reload that interrupts its runs).',
  })

interface SharedServerDaemon {
  /** `server.info` without a project: a status probe must never boot a runtime to answer. */
  readonly info: Effect.Effect<ServerInfo>
  readonly drain: Effect.Effect<void>
  /** `server.handover`: a newer `notre serve` of this home takes this server's runs (`./handover.ts`). */
  readonly handOver: HandOver['ask']
}

export interface SharedServerRouterOptions {
  readonly runtimes: ProjectRuntimesShape
  /** The slot token, compared here for a request that names no project; a project request is authenticated by its app. */
  readonly token: string
  readonly daemon: SharedServerDaemon
}

export type SharedServerApp = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  unknown,
  HttpServerRequest.HttpServerRequest | Scope.Scope | ProjectRuntimeServices
>

/**
 * `POST /invoke/<id>` with no `?project=`: the daemon itself answers `server.info`, `server.drain`, `server.reload` and
 * `server.unload`, so `notre server status` reads a live daemon without booting a project for it, and a reload or unload
 * never needs the project runtime it closes. `GET /health` proves that it holds the slot token. Any other operation without a project is the 400 it always was.
 */
const daemonRequest = Effect.fn('daemon request')(function* (options: SharedServerRouterOptions & { readonly request: HttpServerRequest.HttpServerRequest }) {
  const path = options.request.url.split('?')[0] ?? ''
  // Answered without a token: this is how a terminal learns that the recorded daemon stands here before it sends its token.
  if (options.request.method === 'GET' && path === '/health') {
    const proof = yield* HealthProof.answer(options.token, options.request.url)

    return respond(200, proof === undefined ? { status: 'ok' } : { status: 'ok', proof })
  }
  if (options.request.method !== 'POST' || !path.startsWith('/invoke/')) return missingProject
  const operation = path.slice('/invoke/'.length)
  if (!daemonOperations.has(operation)) return missingProject
  if (bearer(options.request.headers.authorization) !== options.token)
    return respond(401, {
      error: `${operation} needs the shared server token`,
      hint: "Read the token from the slot's `token` file, or run `notre server status` from the installation that owns it.",
    })
  if (operation === 'server.info') return respond(200, yield* options.daemon.info)
  if (operation === 'server.drain') {
    yield* options.daemon.drain
    return respond(200, {})
  }
  const body = yield* bodyOf(options.request)
  if (Option.isNone(body)) return invalidBody(operation)
  if (operation === 'server.handover') {
    const input = Schema.decodeUnknownOption(HandOverInput)(body.value)
    if (Option.isNone(input))
      return respond(400, {
        error: 'server.handover needs a JSON body',
        hint: 'Start `notre serve` from the newer build: it sends `after` and `taker` itself.',
      })
    return yield* options.daemon.handOver(input.value).pipe(
      Effect.map(answer => respond(200, answer)),
      Effect.catchTag('HandOverRefused', refused => Effect.succeed(respond(refused.booting ? 503 : 409, { error: refused.message, hint: refused.hint }))),
    )
  }
  if (operation === 'server.reload') {
    const input = Schema.decodeUnknownOption(ReloadInput)(body.value)
    if (Option.isNone(input)) return invalidBody(operation)
    const reloaded = yield* Effect.exit(options.runtimes.reload(input.value.project, { now: input.value.now === true }))
    return Exit.isFailure(reloaded) ? refusal(reloaded.cause) : respond(200, {})
  }
  const input = Schema.decodeUnknownOption(UnloadInput)(body.value)
  if (Option.isNone(input)) return invalidBody(operation)
  const unloaded = yield* Effect.exit(options.runtimes.unload(input.value.project))

  return Exit.isFailure(unloaded) ? refusal(unloaded.cause) : respond(200, {})
})

/**
 * The daemon's single HTTP app: reads `?project=`, acquires that project's runtime (booting it on first use) and
 * delegates every request — WebSocket upgrade and `POST /invoke/<id>` — to that project's cached transport app. The
 * project stays acquired until the request ends, which for a WebSocket is when its connection closes, so the daemon can
 * tell an attached terminal from an idle project. A request that names no project reaches the daemon-level routes above
 * and nothing else.
 */
export const makeSharedServerRouter: (options: SharedServerRouterOptions) => SharedServerApp = Effect.fn('shared server request route')(function* (
  options: SharedServerRouterOptions,
) {
  const request = yield* HttpServerRequest.HttpServerRequest
  const requested = projectOf(request.url)
  if (requested === undefined) return yield* daemonRequest({ ...options, request })
  const resolved = yield* Effect.exit(canonicalProject(requested))
  if (Exit.isFailure(resolved)) return refusal(resolved.cause)
  const acquired = yield* Effect.exit(options.runtimes.acquire(resolved.value))
  if (Exit.isFailure(acquired)) return refusal(acquired.cause)
  const handle = acquired.value
  return yield* handle.app.pipe(Effect.ensuring(options.runtimes.release(handle)))
})
