import { Caller, defineCliCommand, LiveServe, Output, readInput, type CliPreparation, type ServeConnection } from '@notrecode/cli-plugin'
import { shellGuard } from '@notrecode/tools-core/contracts'
import { Effect, Option, Redacted, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { runShellHook } from '../shell-hook.ts'

const guardInput = Schema.toCodecJson(shellGuard.input)
const guardOutput = Schema.toCodecJson(shellGuard.output)

/** What a refused `/invoke` answers: an `OperationDenied` names `reason`, every other wire error a `message`. */
const WireRefusal = Schema.Struct({
  reason: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})

class GuardUnreachable extends Schema.TaggedError<GuardUnreachable>()('GuardUnreachable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * One `shell.guard` call on the home's running `notre serve`, so every hook of every launched session claims from the one
 * lease map that serve holds: a kernel booted per hook would hold its own and never see another call's slot.
 */
export const guardOnServe = (connection: ServeConnection) => (input: typeof shellGuard.input.Type) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const body = yield* Schema.encodeEffect(guardInput)(input)
    const response = yield* client.execute(
      HttpClientRequest.post(`${connection.url}/invoke/${shellGuard.id}`).pipe(
        HttpClientRequest.setHeaders({ authorization: `Bearer ${Redacted.value(connection.token)}` }),
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
    )
    const answer = yield* response.json
    if (response.status < 300) return yield* Schema.decodeUnknownEffect(guardOutput)(answer)
    const refusal = Option.getOrUndefined(Schema.decodeUnknownOption(WireRefusal)(answer))
    return yield* new GuardUnreachable({
      message: refusal?.reason ?? refusal?.message ?? `notre serve at ${connection.url} answered ${response.status}`,
      hint: refusal?.hint ?? 'Run notre serve --restart, or notre config set agent-runtimes.shellHook false.',
    })
  }).pipe(
    Effect.mapError(error =>
      error instanceof GuardUnreachable
        ? error
        : new GuardUnreachable({
            message: `notre serve at ${connection.url} did not answer shell.guard: ${error.message}`,
            hint: 'Run notre serve --restart.',
          }),
    ),
    Effect.provide(FetchHttpClient.layer),
  )

/**
 * `notre agent-runtimes shell-hook`: the PreToolUse / PostToolUse hook a Claude Code or Codex session that notrecode
 * launched runs for each Bash call (`McpGatewayServer.shellHook`). It reads the hook's JSON on stdin and asks
 * `shell.guard`, so the session's own shell meets the guards `shell.run` meets; a refusal prints the deny both CLIs read.
 * While a `notre serve` answers for this home the call goes there and nothing boots here; without one, this process's
 * kernel answers alone, so the local-main guard holds and spawn limits count only this call.
 */
export const shellHookCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({}),
  prepare: () =>
    Effect.gen(function* () {
      const found = yield* (yield* LiveServe).connection
      const preparation: CliPreparation<ServeConnection | undefined> = Option.isSome(found) ? { boot: 'none', value: found.value } : { value: undefined }

      return preparation
    }),
  run: ({ prepared }) =>
    Effect.gen(function* () {
      const out = yield* Output
      const stdin = yield* readInput('-').pipe(Effect.orElseSucceed(() => ''))
      const answer =
        prepared === undefined
          ? yield* Effect.flatMap(Caller, caller =>
              runShellHook(stdin, { guard: input => caller.invoke(shellGuard, input), explain: error => ({ message: error.message, hint: error.hint }) }),
            )
          : yield* runShellHook(stdin, { guard: guardOnServe(prepared), explain: error => ({ message: error.message, hint: error.hint }) })
      if (answer.printed !== undefined) yield* out.line(answer.printed)
    }).pipe(Effect.withSpan('agent-runtimes shell-hook')),
})
