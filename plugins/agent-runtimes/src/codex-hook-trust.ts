import type { ExternalLaunch } from '@notrecode/agent-runtime-contracts/protocol'
import type { CodexGuardHookStatus } from '@notrecode/agent-runtime-contracts/accounts'
import { ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import { type Cause, Duration, Effect, Option, Queue, Record, Schema, Semaphore, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { processState } from '@notrecode/kernel/process-state'
import { codexHookArgs } from './codex-config.ts'
import { codexReadingHook } from './only-reads-hooks.ts'

const HookEntry = Schema.Struct({
  key: Schema.String,
  source: Schema.String,
  command: Schema.optionalKey(Schema.NullOr(Schema.String)),
  enabled: Schema.optionalKey(Schema.Boolean),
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
    message: `notrecode could not read or record Codex's trust in its shell hook: ${message}`,
    hint: 'Update Codex (`npm i -g @openai/codex@latest`) and try again, or run Codex turns without the hook: `notre config set agent-runtimes.shellHook false`.',
  })

/** One writer per Codex home: Codex rewrites `config.toml` whole, so two writes at once could lose one. */
const homeLocks = processState({ key: '@notrecode/agent-runtimes/codex-hook-trust#homeLocks', make: () => new Map<string, Semaphore.Semaphore>() })
const lockOf = (launch: CodexLaunch) => {
  const home = launch.environment['CODEX_HOME'] ?? ''
  const known = homeLocks.get(home)
  if (known !== undefined) return known
  const made = Semaphore.makeUnsafe(1)
  homeLocks.set(home, made)
  return made
}

/**
 * A short-lived `codex app-server` started with only the hook flags (Codex keys a session-flag hook by its event and
 * position, not by the other flags), answering `hooks/list` for those hooks and taking `config/batchWrite` edits the way
 * Codex's own hook review writes them. Codex alone knows a hook's hash, so trust is read and written through it.
 */
const withHookSession = <A>(
  launch: CodexLaunch,
  use: (session: {
    readonly hooks: ReadonlyArray<typeof HookEntry.Type>
    readonly write: (edits: ReadonlyArray<Schema.Json>) => Effect.Effect<unknown, ExternalAgentFailure>
  }) => Effect.Effect<A, ExternalAgentFailure>,
) => {
  const timeout = Duration.millis(launch.timeoutMs ?? 20_000)
  return Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* launch.spawner
        .spawn(
          ChildProcess.make(launch.binary, [...launch.extraArgs, ...codexHookArgs(launch.gateway, launch.onlyReads === true), 'app-server'], {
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
      let next = 0
      const ask = (method: string, params: Schema.Json) => {
        next += 1
        return Effect.andThen(Queue.offer(writes, `${JSON.stringify({ id: next, method, params })}\n`), replyTo(next, method))
      }

      yield* ask('initialize', { clientInfo: { name: 'notrecode', version: '1' } })
      yield* Queue.offer(writes, `${JSON.stringify({ method: 'initialized' })}\n`)
      const listed = yield* ask('hooks/list', { cwds: [launch.cwd] }).pipe(
        Effect.flatMap(result =>
          decodeHooks(result).pipe(Effect.mapError(() => refusedTrust('Codex answered hooks/list in a shape this version does not read'))),
        ),
      )
      const hooks = listed.data.flatMap(entry => entry.hooks).filter(hook => hook.source === 'sessionFlags')
      return yield* use({
        hooks,
        write: edits => ask('config/batchWrite', { edits: [...edits], filePath: null, expectedVersion: null, reloadUserConfig: false }),
      })
    }),
  ).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(refusedTrust(`Codex did not answer within ${Duration.format(timeout)}`)) }))
}

const isTrusted = (hook: typeof HookEntry.Type) => hook.trustStatus === 'trusted' || hook.trustStatus === 'managed'

/** The hook that refuses writes is listed after the guard's: Codex runs it only when it is on and trusted. */
const holds = (launch: CodexLaunch, hooks: ReadonlyArray<typeof HookEntry.Type>) => {
  const command = codexReadingHook(launch.gateway?.name).command

  return hooks.some(hook => hook.command === command && hook.enabled !== false && isTrusted(hook))
}

const unheld = (adopted: boolean) =>
  new ExternalAgentFailure({
    message: 'this thread only reads (its setting, or plan mode), and Codex would skip the hook that refuses writes, so the turn was not started',
    hint: adopted
      ? 'This Codex home is your own, and notrecode may not record its trust there: `notre config set agent-runtimes.codexHookTrust allHomes` lets it. Or use an account notrecode signed in.'
      : 'Its configuration switches session hooks off (`features.hooks`, or a managed policy). Pick another account or model for this thread.',
  })

const trustIn = (launch: CodexLaunch) =>
  withHookSession(launch, session => {
    const untrusted = session.hooks.filter(hook => !isTrusted(hook))
    if (untrusted.length === 0) return Effect.succeed({ trusted: 0 })
    const state = Object.fromEntries(untrusted.map(hook => [hook.key, { trusted_hash: hook.currentHash }]))
    return Effect.as(session.write([{ keyPath: 'hooks.state', value: state, mergeStrategy: 'upsert' }]), { trusted: untrusted.length })
  }).pipe(lockOf(launch).withPermit)

const statusOf = (hooks: ReadonlyArray<typeof HookEntry.Type>): CodexGuardHookStatus['state'] => {
  if (hooks.length === 0) return 'notApplicable'
  if (hooks.every(hook => hook.trustStatus === 'managed')) return 'managed'
  if (hooks.every(isTrusted)) return 'trusted'
  if (hooks.some(hook => hook.trustStatus === 'modified')) return 'changed'
  return 'untrusted'
}

/**
 * Codex runs a hook passed with `-c hooks.*` only once `$CODEX_HOME/config.toml` trusts its hash, and skips an untrusted
 * one with a warning, which would let every command past the guard. A launch trusts the hook on its own in every home
 * it runs in, unless `shellHookTrust` is `notrecodeHomes`: then only in a home notrecode made (`ownsHome`), and an
 * adopted home, the person's own `~/.codex` or a turn with no account runs with the guard off until the person trusts
 * the hook (`codexGuardHook`). A trusted hook costs one listing (about 0.1 s); nothing else in the config changes.
 */
export const ensureCodexHookTrust = Effect.fn('codex hook trust')(function* (launch: CodexLaunch) {
  if (codexHookArgs(launch.gateway, launch.onlyReads === true).length === 0) return { trusted: 0 }
  const adopted = launch.gateway?.shellHookTrust === 'notrecodeHomes' && !launch.ownsHome
  if (launch.onlyReads === true) {
    const written = adopted ? { trusted: 0 } : yield* trustIn(launch)
    // Read again after the write: a managed Codex can switch session hooks off, and it runs a tool whose hook it skipped.
    if (yield* withHookSession(launch, session => Effect.succeed(holds(launch, session.hooks)))) return written

    return yield* unheld(adopted)
  }
  if (adopted) return { trusted: 0 }
  return yield* trustIn(launch)
})

/**
 * The person's own action on one Codex home: read whether notrecode's guard hook is trusted there, trust it, or revoke
 * it. Revoke clears only the entries Codex reports trusted for notrecode's current hook command, never another hook's.
 */
export const codexGuardHook = Effect.fn('codex guard hook')(function* (launch: CodexLaunch, action: 'status' | 'trust' | 'revoke') {
  const command = launch.gateway?.shellHook ?? null
  if (command === null) return { state: 'notApplicable' as const, command }
  if (action === 'trust') yield* trustIn(launch)
  if (action === 'revoke')
    yield* withHookSession(launch, session => {
      const ours = session.hooks.filter(hook => hook.trustStatus === 'trusted')
      if (ours.length === 0) return Effect.void
      return session.write(ours.map(hook => ({ keyPath: `hooks.state.${JSON.stringify(hook.key)}`, value: null, mergeStrategy: 'replace' })))
    }).pipe(lockOf(launch).withPermit)
  const state = yield* withHookSession(launch, session => Effect.succeed(statusOf(session.hooks)))

  return { state, command }
})
