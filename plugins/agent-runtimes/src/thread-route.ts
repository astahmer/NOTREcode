import { ThreadModelRoute } from '@notrecode/agent-loop/contracts'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { RoutePick } from '@notrecode/runtime-contracts/route-pick'
import { Effect, Option, Schema } from 'effect'
import { cliModel } from './protocols.ts'

/** The model and the account a thread itself asks for, for a turn of `agent` whose caller names neither. */
export const threadRoute = Effect.fnUntraced(function* (input: { readonly threadId: string; readonly agent: string }) {
  // The thread's own `agent-loop.defaultModel` selects the model when the caller names none, read here at the
  // turn's boundary: this turn runs what the thread asked for, not what the next one sets.
  const selected = yield* resolveSetting({ key: 'agent-loop.defaultModel', threadId: input.threadId, schema: Schema.String, threadOnly: true })
  const ambient = Option.getOrUndefined(selected)
  // An ambient default from another provider is dropped here, not refused: a thread can hold `opencode-go/…`
  // while this runtime runs its own model (a Claude login beside an opencode-go key), and the runtime's model
  // is what an unasked turn runs. Only the thread's own namespace is kept — never dropped silently as if it
  // were absent — and an explicit `agent.run { model }` is still refused by the turn when it is foreign.
  const ambientModel = ambient === undefined || Option.isSome(cliModel(input.agent, ambient)) ? ambient : undefined
  const storedRoute = Option.getOrUndefined(
    yield* resolveSetting({ key: 'agent-loop.modelRoute', threadId: input.threadId, schema: ThreadModelRoute, threadOnly: true }),
  )
  // The route the thread keeps binds this turn to its account only when a person picked it: with any other, the
  // account chosen for the thread, a live prompt cache and the priorities decide.
  const kept = storedRoute === undefined ? undefined : RoutePick.free(storedRoute)

  return { ambientModel, storedRoute, kept }
})
