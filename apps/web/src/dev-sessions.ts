import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host, testOwnerLoss } from '@notrecode/host'
import { Cause, ConfigProvider, Console, Deferred, Effect, Exit, Option, Schema, Scope, Stdio, Stream } from 'effect'
import { runDev } from './dev.ts'
import { closeLast } from './last-close.ts'

/**
 * The dev entry for a test run: one process that serves one dev session after another, each on a home, a port and an
 * environment of its own. Loading the server's modules and compiling them is most of a boot (2–4 s of CPU, then 0.4 s for
 * the next home), so the process keeps that and nothing else: a session is `dev.ts`'s own command run in a scope, and
 * closing it runs the finalizers a stopped dev server runs.
 *
 * It reads one JSON request per line: `{"open":{"args":[…],"env":{…}}}` starts a session, which prints the dev entry's
 * `READY` line, and `{"close":true}` ends it and prints `CLOSED <resident bytes>`. The end of its input, the loss of the
 * test run and a session that fails end the process.
 */
const Request = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ open: Schema.Struct({ args: Schema.Array(Schema.String), env: Schema.Record(Schema.String, Schema.String) }) }),
    Schema.Struct({ close: Schema.Literal(true) }),
  ]),
)

/** The whole environment becomes the session's: a variable the last one had and this one lacks is gone. */
const useEnvironment = (env: Readonly<Record<string, string>>) =>
  Effect.sync(() => {
    const own = globalThis.process.env
    for (const name of Object.keys(own)) if (!(name in env)) delete own[name]
    Object.assign(own, env)
  })

const sessions = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const failed = yield* Deferred.make<never, unknown>()
  let current: Option.Option<Scope.Closeable> = Option.none()
  const close = Effect.suspend(() => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: `current` is cleared before the scope closes.
    const scope = current
    current = Option.none()
    return Option.match(scope, { onNone: () => Effect.void, onSome: open => Scope.close(open, Exit.void) })
  })
  // A worker that dies with a session open cannot force the end of this process: past the limit it ends itself, with its
  // group (it leads its own).
  const host = yield* Host
  yield* Effect.addFinalizer(() => closeLast({ close, end: host.signalGroup({ pid: host.pid, signal: 'SIGKILL' }).pipe(Effect.ignore) }))

  const serve = stdio.stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(line =>
      Effect.gen(function* () {
        const request = yield* Schema.decodeUnknownEffect(Request)(line)
        if ('close' in request) {
          yield* close
          return yield* Console.log(`CLOSED ${String(globalThis.process.memoryUsage().rss)}`)
        }
        yield* useEnvironment(request.open.env)
        const scope = yield* Scope.make()
        current = Option.some(scope)
        yield* runDev(request.open.args).pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ...request.open.env }))),
          Effect.onExit(exit => (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause) ? Deferred.failCause(failed, exit.cause) : Effect.void)),
          Effect.forkIn(scope),
        )
      }),
    ),
  )
  const ownerLoss = yield* testOwnerLoss
  yield* Effect.raceFirst(
    Effect.raceFirst(serve, Deferred.await(failed)),
    Option.getOrElse(ownerLoss, () => Effect.never),
  )
}).pipe(Effect.scoped)

if (import.meta.main) sessions.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
