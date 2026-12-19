import type { ExternalLaunch } from '@notrecode/agent-runtime-contracts/protocol'
import { ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import { type Cause, Duration, Effect, Option, Queue, Record, Schema, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { codexShellHookArgs } from './codex-config.ts'

const HookEntry = Schema.Struct({
  key: Schema.String,
  source: Schema.String,
  currentHash: Schema.String,
  trustStatus: Schema.String,
})

const HooksList = Schema.Struct({
  data: Schema.Array(Schema.Struct({ hooks: Schema.Array(HookEntry) })),
})

const Reply = Schema.Struct({
  id: Schema.optionalKey(Schema.Number),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
})

const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(Reply))
const decodeHooks = Schema.decodeUnknownEffect(HooksList)

interface CodexLaunch extends ExternalLaunch {
  /** How long Codex may take to answer; default 20 s. */
  readonly timeoutMs?: number
}

const refusedTrust = (message: string) =>
  new ExternalAgentFailure({
    message: `notrecode could not record Codex's trust in its shell hook: ${message}`,
    hint: 'Update Codex (`npm i -g @openai/codex@latest`) and start the turn again, or run Codex turns without the hook: `notre config set agent-runtimes.shellHook false`.',
  })

/**
 * Codex runs a hook passed with `-c hooks.*` only once `$CODEX_HOME/config.toml` trusts its hash, and skips an untrusted
 * one with a warning, which would let every command past the guard. Codex alone knows the hash, so this asks a
 * short-lived `codex app-server` with the turn's own flags (`hooks/list`) and lets it write the trust of the session-flag
 * hooks it lists (`config/batchWrite` on `hooks.state`), the way Codex's own hook review does. Only the hook flags go to that server: Codex keys a session-flag hook by its event and position, not by the other
 * flags. A trusted hook costs one listing (about 0.1 s); nothing else in the account's config changes. Only a home
 * notrecode made (`ownsHome`) is written on its own: the person's own `~/.codex`, an adopted home or a turn with no
 * account is never touched here, and runs with the guard off until the person trusts the hook.
 */
export const ensureCodexHookTrust = Effect.fn('codex hook trust')(function* (launch: CodexLaunch) {
  const hookArgs = codexShellHookArgs(launch.gateway)
  if (hookArgs.length === 0 || !launch.ownsHome) return { trusted: 0 }
  const timeout = Duration.millis(launch.timeoutMs ?? 20_000)
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* launch.spawner
        .spawn(
          ChildProcess.make(launch.binary, [...launch.extraArgs, ...hookArgs, 'app-server'], {
            cwd: launch.cwd,
            env: Record.map(launch.environment, value => value ?? undefined),
            extendEnv: launch.extendEnv,
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'ignore',
            forceKillAfter: '1 second',
          }),
        )
        .pipe(Effect.mapError(error => refusedTrust(`${launch.binary} app-server did not start (${error.message})`)))
      const writes = yield* Queue.unbounded<string>()
      const encoder = new TextEncoder()
      yield* Effect.forkScoped(Stream.run(Stream.fromQueue(writes).pipe(Stream.map(line => encoder.encode(line))), handle.stdin).pipe(Effect.ignore))
      const replies = yield* Queue.unbounded<typeof Reply.Type, Cause.Done>()
      yield* Effect.forkScoped(
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach(line => Option.match(decodeReply(line), { onNone: () => Effect.void, onSome: reply => Queue.offer(replies, reply) })),
          Effect.ensuring(Queue.end(replies)),
          Effect.ignore,
        ),
      )
      const replyTo = (id: number, method: string): Effect.Effect<unknown, ExternalAgentFailure> =>
        Queue.take(replies).pipe(
          Effect.catch(() => Effect.fail(refusedTrust(`Codex stopped before it answered ${method}`))),
          Effect.flatMap(reply => {
            if (reply.id !== id) return replyTo(id, method)
            if (reply.error !== undefined) return Effect.fail(refusedTrust(`Codex refused ${method}: ${reply.error.message}`))
            return Effect.succeed(reply.result)
          }),
        )
      const ask = (id: number, method: string, params: Schema.Json) =>
        Effect.andThen(Queue.offer(writes, `${JSON.stringify({ id, method, params })}\n`), replyTo(id, method))

      yield* ask(1, 'initialize', { clientInfo: { name: 'notrecode', version: '1' } })
      yield* Queue.offer(writes, `${JSON.stringify({ method: 'initialized' })}\n`)
      const listed = yield* ask(2, 'hooks/list', { cwds: [launch.cwd] }).pipe(
        Effect.flatMap(result =>
          decodeHooks(result).pipe(Effect.mapError(() => refusedTrust('Codex answered hooks/list in a shape this version does not read'))),
        ),
      )
      const untrusted = listed.data
        .flatMap(entry => entry.hooks)
        .filter(hook => hook.source === 'sessionFlags' && hook.trustStatus !== 'trusted' && hook.trustStatus !== 'managed')
      if (untrusted.length === 0) return { trusted: 0 }
      const state = Object.fromEntries(untrusted.map(hook => [hook.key, { trusted_hash: hook.currentHash }]))
      yield* ask(3, 'config/batchWrite', {
        edits: [{ keyPath: 'hooks.state', value: state, mergeStrategy: 'upsert' }],
        filePath: null,
        expectedVersion: null,
        reloadUserConfig: false,
      })

      return { trusted: untrusted.length }
    }),
  ).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(refusedTrust(`Codex did not answer within ${Duration.format(timeout)}`)) }))
})
