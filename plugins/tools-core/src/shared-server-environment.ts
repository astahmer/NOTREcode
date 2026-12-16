import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { SharedServerEnvironmentShape } from '@notrecode/runtime-contracts/shared-server'
import { Effect, Option, Schema } from 'effect'
import { withoutContextVariables } from './context-env.ts'
import { shellEnvironment } from './contracts.ts'

/**
 * Defensive only: the default `shell.environment` implementation ships with this plugin (`process-environment`), so a
 * profile that reaches this has no fallback at all. A defect, not a typed failure, because the contract has no error
 * channel.
 */
class MissingDefaultEnvironment extends Schema.TaggedError<MissingDefaultEnvironment>()('MissingDefaultEnvironment', {
  operationId: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The environment a tool starts from, in a shared server that boots one runtime per project and serves every terminal
 * attached to it: it belongs to the calling thread, never to the process and never to another terminal.
 *
 * 1. a thread bound to a session gets that terminal's environment;
 * 2. a thread in a project a session booted gets that project's environment, which is the allowlist subset and never a
 *    terminal's full environment;
 * 3. anything else keeps the previous implementation, this process's environment: the daemon's allowlist.
 *
 * An implementation, not an `around`: the plan must show which of the three answered, and `previous` is this plugin's own
 * default that reports the process's environment, so nothing is copied from a session that does not describe the calling
 * thread. Only a kernel the shared server booted provides the sessions, so a one-shot `notre` command is untouched.
 */
export const sharedServerEnvironment = (sessions: SharedServerEnvironmentShape) =>
  contribute(shellEnvironment).impl({
    name: 'session-environment',
    strength: 'normal',
    run: (_input, previous) =>
      Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        const bound = sessions.envFor(invocation.scope.thread)
        if (Option.isSome(bound)) return { env: withoutContextVariables(bound.value) }
        const project = sessions.projectEnv(invocation.scope.project)
        if (Option.isSome(project)) return { env: withoutContextVariables(project.value) }
        if (Option.isSome(previous)) return yield* previous.value({})
        return yield* Effect.die(
          new MissingDefaultEnvironment({
            operationId: 'shell.environment',
            hint: 'Load the tools-core plugin in this runtime: it contributes the default shell environment.',
          }),
        )
      }),
  })
