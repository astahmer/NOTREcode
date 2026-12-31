import { Effect } from 'effect'
import { CallerGrant, CallerOwner, CallerSession, CurrentInvocation } from './invocation.ts'

/**
 * Runs one call as `plugin`'s own service, on behalf of whoever called it (`BridgedCall`'s `AsPlugin`). The caller's
 * active grant, session and owner standing do not carry over, as for a trusted producer publishing from its own process; the
 * caller stays named in `onBehalfOf`, so an audience that follows it (`Caller`) still reaches that person.
 */
export const asPluginService =
  (plugin: string) =>
  <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const caller = yield* CurrentInvocation
      return yield* call.pipe(
        Effect.provideService(CurrentInvocation, {
          participant: { id: plugin, kind: 'service', onBehalfOf: caller.participant },
          answeringGrant: caller.answeringGrant ?? (yield* CallerGrant),
          scope: caller.scope,
          correlationId: caller.correlationId,
        }),
        Effect.provideService(CallerGrant, undefined),
        Effect.provideService(CallerSession, undefined),
        Effect.provideService(CallerOwner, false),
      )
    })
