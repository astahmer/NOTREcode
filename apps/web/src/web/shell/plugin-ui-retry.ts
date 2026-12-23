import { Effect, Predicate, Schedule } from 'effect'

/**
 * A load of the plugins' UI the server failed or the socket cut, asked again: from 0.25 s, doubling, six times (about
 * 16 s) before the page draws what it has. A page whose credential may not list the UI is final at once.
 */
export const retriedPluginUi = <A, E, R>(load: Effect.Effect<A, E, R>) =>
  load.pipe(Effect.retry({ while: error => !Predicate.isTagged(error, 'OperationDenied'), schedule: Schedule.exponential('250 millis'), times: 6 }))
