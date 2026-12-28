import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { RoutePick } from '@notrecode/runtime-contracts/route-pick'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Option } from 'effect'
import type { ThreadModelRoute } from './contracts.ts'
import type { Settings } from './settings.ts'
import { ThreadSettings } from './thread-settings.ts'

/**
 * Whether the caller made the thread themselves; no when that cannot be read. An imported thread names the author its
 * document names, so it says nothing about who made it here.
 */
const madeByCaller = Effect.fnUntraced(function* (threadId: string) {
  const { participant } = yield* CurrentInvocation
  const kernel = yield* Kernel
  const thread = Option.getOrUndefined(yield* Effect.option(kernel.invoke(threadsGet, { thread: threadId })))
  const by = thread?.createdBy

  return (
    by !== undefined &&
    thread?.importedFrom === null &&
    by.kind === 'human' &&
    by.id === participant.id &&
    by.installation === (participant.installation ?? null)
  )
})

/**
 * A default as the thread it starts takes it: the pick of the person who set it counts in a thread they made, and nowhere
 * else. A thread an agent or an automation made runs on the same model, as a choice nobody made for it.
 */
const takenBy = (threadId: string, route: ThreadModelRoute): Effect.Effect<ThreadModelRoute, never, Kernel> =>
  route.pickedBy === undefined ? Effect.succeed(route) : Effect.map(madeByCaller(threadId), own => (own ? route : RoutePick.unmarked(route)))

/** What a person's first turn in a thread with no choice of its own runs on: "Use for new threads", else the default model. */
const startFor = Effect.fnUntraced(function* (settings: Pick<Settings, 'startRoute'>, threadId: string) {
  const route = (yield* ThreadSettings.startRoute) ?? settings.startRoute

  return route === undefined ? undefined : yield* takenBy(threadId, route)
})

export class StartRoute {
  static readonly takenBy = takenBy
  static readonly of = startFor
}
