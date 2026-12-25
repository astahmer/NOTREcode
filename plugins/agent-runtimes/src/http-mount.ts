import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { shellGuard } from '@notrecode/tools-core/contracts'
import { Authenticate } from '@notrecode/transport'
import type { HttpMount, HttpMountContext, MountedRoute } from '@notrecode/transport/http-mount'
import { Effect, type Layer } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { runShellHook } from './shell-hook.ts'

/** The status a Pre answer carries when its claim holds a slot, so the hook knows a Post must give it back. */
export const slotHeldStatus = 201

const refusedStatus = 401

/**
 * `POST <prefix>` with the serve's password (or the owner token) on the first line and the hook's stdin after it: the launched session's shell hook
 * (`shellHookScript`) runs `runShellHook` here, in the serve that holds the one lease map, so the hook itself is a shell
 * script instead of a CLI boot. The token travels in the body because a header would put it on curl's argv.
 */
const shellHookRoute = (options: {
  readonly kernel: KernelShape
  readonly prefix: string
  readonly authenticate: Layer.Layer<Authenticate>
}): MountedRoute => ({
  prefix: options.prefix,
  app: Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== 'POST') return HttpServerResponse.text('POST only', { status: 405 })
    const body = yield* request.text.pipe(
      Effect.orElseSucceed(() => ''),
      Effect.withSpan('shell-hook request read'),
    )
    const newline = body.indexOf('\n')
    if (newline < 0) return HttpServerResponse.text('the password this server recorded, then the hook input', { status: refusedStatus })
    const authenticated = yield* Effect.flatMap(Authenticate, service => service.authenticate(body.slice(0, newline))).pipe(
      Effect.provide(options.authenticate),
      Effect.option,
    )
    if (authenticated._tag === 'None' || authenticated.value.owner !== true)
      return HttpServerResponse.text('not a password of this server', { status: refusedStatus })
    const answer = yield* runShellHook(body.slice(newline + 1), {
      guard: input => options.kernel.invoke(shellGuard, input),
      explain: error => (error._tag === 'OperationDenied' ? { message: error.reason, hint: error.hint ?? '' } : { message: error.message, hint: '' }),
    }).pipe(
      Effect.provideService(CurrentInvocation, {
        participant: authenticated.value.participant,
        scope: authenticated.value.scope,
        correlationId: 'shell-hook',
      }),
      Effect.withSpan('shell-hook check'),
    )
    if (answer.held) return HttpServerResponse.empty({ status: slotHeldStatus })

    return HttpServerResponse.text(answer.printed ?? '')
  }).pipe(Effect.withSpan('shell-hook answer')),
})

/** The route unless the plugin is off: a launched session's hook falls back to the CLI when nothing answers here. */
export const httpMount: HttpMount = (context: HttpMountContext) =>
  Effect.succeed(
    context.entry?.enabled === false ? undefined : shellHookRoute({ kernel: context.kernel, prefix: context.prefix, authenticate: context.authenticate }),
  )
